import { readFileSync } from 'node:fs';
import { parsePricing, type Pricing } from './usage.ts';
import { parseShopConfig, type ShopConfig } from './shop/config.ts';
import {
  DEFAULT_LIMITS,
  PolicyEngine,
  fail,
  ok,
  type AgentKind,
  type AgentProfile,
  type Limits,
  type Result,
  type RiskTier,
  type ToolSpec,
  type WorkflowEngine,
} from '@ai-company/core';
import { parseModelRef, type ModelOptions } from '@ai-company/agents';
import { DEFAULT_CHECK_SETTINGS, DEFAULT_TOOL_SETTINGS, isProposalTool, worstCaseCallMs, type CheckSettings, type ToolRegistry, type ToolSettings } from '@ai-company/gateway';

/**
 * Company configuration: tools with risk tiers, the tier-2 auto-approve list,
 * limits and the agent roster. Written by the CEO and read at boot; agents
 * can never change it at runtime.
 */
export interface CompanyConfig {
  tools: ToolSpec[];
  autoApproveTier2: string[];
  limits: Partial<Limits>;
  /** `model` is a "<provider>:<model>" ref, e.g. "ollama:qwen3:8b". */
  agents: Omit<AgentProfile, 'paused' | 'benched'>[];
  /** Per-agent model options. Runtime config only: never registered with the engine or logged as events. */
  modelOptions: Record<string, ModelOptions>;
  /** The CEO's notes per role ("how to do this job"), shown to agents with that role. */
  roleNotes: Record<string, string>;
  /** Per-tool gateway limits (timeout, attempts, rate); defaults for the rest. */
  toolSettings: Record<string, Partial<ToolSettings>>;
  /** Rules for the automated checks of submissions (gate 3). */
  checks: CheckSettings;
  /** USD per million prompt/output tokens, by "<provider>:<model>" or "<provider>". Shown as cost in the office (M6). */
  pricing: Pricing;
  /** The shop team's settings, schedules and monitors (ADR 0006); null for a company without a shop. */
  shop: ShopConfig | null;
}

const wholeNumber = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

function parseChecks(raw: unknown): CheckSettings {
  const checks = structuredClone(DEFAULT_CHECK_SETTINGS);
  if (raw === undefined) return checks;
  const c = raw as any;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('"checks" must be an object');
  for (const key of Object.keys(c)) if (key !== 'content' && key !== 'email') throw new Error(`unknown checks section "${key}" (content, email)`);
  for (const section of ['content', 'email'] as const) {
    const v = c[section];
    if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) throw new Error(`checks.${section} must be an object`);
  }
  if (c.content !== undefined) {
    for (const key of Object.keys(c.content)) {
      if (key !== 'minWords' && key !== 'maxWords') throw new Error(`unknown checks.content field "${key}" (minWords, maxWords)`);
      if (!wholeNumber(c.content[key], 0, 1_000_000)) throw new Error(`checks.content.${key} must be a whole number`);
      checks.content[key as 'minWords' | 'maxWords'] = c.content[key];
    }
    if (checks.content.minWords > checks.content.maxWords) throw new Error('checks.content.minWords is above maxWords');
  }
  if (c.email !== undefined) {
    for (const key of Object.keys(c.email)) {
      if (key === 'maxBodyWords') {
        if (!wholeNumber(c.email.maxBodyWords, 1, 1_000_000)) throw new Error('checks.email.maxBodyWords must be a positive whole number');
        checks.email.maxBodyWords = c.email.maxBodyWords;
      } else if (key === 'allowedRecipients') {
        const list = c.email.allowedRecipients;
        if (!Array.isArray(list) || !list.every((x: unknown) => typeof x === 'string' && /^[^\s@]*@[^\s@]+\.[^\s@]+$/.test(x))) {
          throw new Error('checks.email.allowedRecipients must be addresses ("ceo@example.com") or domains ("@example.com")');
        }
        checks.email.allowedRecipients = [...list];
      } else {
        throw new Error(`unknown checks.email field "${key}" (allowedRecipients, maxBodyWords)`);
      }
    }
  }
  return checks;
}

const TOOL_SETTING_CHECKS: Record<keyof ToolSettings, (v: unknown) => boolean> = {
  timeoutMs: (v) => Number.isInteger(v) && (v as number) >= 100 && (v as number) <= 600_000,
  maxAttempts: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10,
  ratePerMinute: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10_000,
};

const OPTION_CHECKS: Record<keyof ModelOptions, (v: unknown) => boolean> = {
  temperature: (v) => typeof v === 'number' && v >= 0 && v <= 2,
  numCtx: (v) => Number.isInteger(v) && (v as number) >= 512 && (v as number) <= 1_048_576,
  think: (v) => typeof v === 'boolean',
  maxTokens: (v) => Number.isInteger(v) && (v as number) >= 256 && (v as number) <= 131_072,
};

function parseModelOptions(agentId: string, raw: unknown): ModelOptions {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`agent "${agentId}" options must be an object`);
  const options: ModelOptions = {};
  for (const [key, value] of Object.entries(raw)) {
    const check = OPTION_CHECKS[key as keyof ModelOptions];
    if (!check) throw new Error(`agent "${agentId}" has unknown option "${key}" (temperature, numCtx, think, maxTokens)`);
    if (!check(value)) throw new Error(`agent "${agentId}" option ${key} is invalid`);
    (options as Record<string, unknown>)[key] = value;
  }
  return options;
}

const KINDS: readonly AgentKind[] = ['orchestrator', 'worker', 'reviewer'];
const LIMIT_KEYS: readonly (keyof Limits)[] = [
  'maxSteps',
  'maxTokensPerTask',
  'maxWallMs',
  'maxReviewAttempts',
  'repeatedCallLimit',
  'stuckAfterMs',
  'circuitBreakerEscalations',
  'budgetWarnAt',
  'maxReplans',
];

export function loadCompanyConfig(path: string): CompanyConfig {
  return parseCompanyConfig(JSON.parse(readFileSync(path, 'utf8')));
}

/** Validates config at boot. Bad config is an operator error, so this throws. */
export function parseCompanyConfig(raw: unknown): CompanyConfig {
  const c = raw as Record<string, unknown>;
  if (!c || typeof c !== 'object') throw new Error('company config must be an object');
  if (!Array.isArray(c.tools)) throw new Error('company config needs a "tools" array');
  if (!Array.isArray(c.agents)) throw new Error('company config needs an "agents" array');

  const toolSettings: Record<string, Partial<ToolSettings>> = {};
  const tools: ToolSpec[] = c.tools.map((t: any, i: number) => {
    if (typeof t?.name !== 'string' || !t.name) throw new Error(`tools[${i}] needs a name`);
    if (![0, 1, 2, 3].includes(t.tier)) throw new Error(`tool "${t.name}" needs a tier of 0, 1, 2 or 3`);
    for (const key of Object.keys(t)) {
      if (!['name', 'tier', 'description', ...Object.keys(TOOL_SETTING_CHECKS)].includes(key)) {
        throw new Error(`tool "${t.name}" has unknown field "${key}" (description, timeoutMs, maxAttempts, ratePerMinute)`);
      }
    }
    for (const [key, check] of Object.entries(TOOL_SETTING_CHECKS) as [keyof ToolSettings, (v: unknown) => boolean][]) {
      if (t[key] === undefined) continue;
      if (!check(t[key])) throw new Error(`tool "${t.name}" ${key} is out of range`);
      (toolSettings[t.name] ??= {})[key] = t[key];
    }
    return { name: t.name, tier: t.tier as RiskTier, ...(typeof t.description === 'string' ? { description: t.description } : {}) };
  });

  const autoApproveTier2 = c.autoApproveTier2 ?? [];
  if (!Array.isArray(autoApproveTier2) || !autoApproveTier2.every((s) => typeof s === 'string')) {
    throw new Error('"autoApproveTier2" must be an array of tool names');
  }

  const limits: Partial<Limits> = {};
  if (c.limits !== undefined) {
    if (typeof c.limits !== 'object' || c.limits === null) throw new Error('"limits" must be an object');
    for (const [key, value] of Object.entries(c.limits)) {
      if (!LIMIT_KEYS.includes(key as keyof Limits)) throw new Error(`unknown limit "${key}"`);
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`limit "${key}" must be a positive number`);
      limits[key as keyof Limits] = value;
    }
  }

  const ids = new Set<string>();
  const modelOptions: Record<string, ModelOptions> = {};
  const agents = c.agents.map((a: any, i: number) => {
    for (const field of ['id', 'name', 'role', 'model'] as const) {
      if (typeof a?.[field] !== 'string' || !a[field]) throw new Error(`agents[${i}] needs a "${field}"`);
    }
    if (!parseModelRef(a.model)) throw new Error(`agent "${a.id}" model must be "<provider>:<model>", e.g. "ollama:qwen3:8b"`);
    modelOptions[a.id] = parseModelOptions(a.id, a.options);
    if (!KINDS.includes(a.kind)) throw new Error(`agent "${a.id}" has unknown kind "${a.kind}"`);
    if (!Array.isArray(a.tools) || !a.tools.every((t: unknown) => typeof t === 'string')) throw new Error(`agent "${a.id}" needs a "tools" array`);
    if (a.kind !== 'worker' && a.tools.length) throw new Error(`agent "${a.id}" is a ${a.kind}; only workers get tools`);
    if (ids.has(a.id)) throw new Error(`duplicate agent id "${a.id}"`);
    ids.add(a.id);
    return { id: a.id, name: a.name, kind: a.kind as AgentKind, role: a.role, model: a.model, tools: [...a.tools] };
  });

  const toolNames = new Set(tools.map((t) => t.name));
  for (const a of agents) {
    const unknown = a.tools.filter((t: string) => !toolNames.has(t));
    if (unknown.length) throw new Error(`agent "${a.id}" lists unknown tools: ${unknown.join(', ')}`);
  }

  const roleNotes: Record<string, string> = {};
  if (c.roles !== undefined) {
    if (typeof c.roles !== 'object' || c.roles === null || Array.isArray(c.roles)) throw new Error('"roles" must be an object of role → notes');
    for (const [role, notes] of Object.entries(c.roles)) {
      if (typeof notes !== 'string' || notes.length > 4_000) throw new Error(`notes for role "${role}" must be text of at most 4000 characters`);
      roleNotes[role] = notes;
    }
  }

  // A call (every attempt, backoff and rate-limit wait) must end before the
  // stuck timer could escalate its task for silence. Other limits (wall time,
  // budget) can still end a task mid-call; its result is then recorded late.
  const stuckAfterMs = limits.stuckAfterMs ?? DEFAULT_LIMITS.stuckAfterMs;
  for (const t of tools) {
    const worst = worstCaseCallMs({ ...DEFAULT_TOOL_SETTINGS, ...toolSettings[t.name] });
    if (worst >= stuckAfterMs) {
      throw new Error(`tool "${t.name}": one call can take up to ${worst} ms with its timeout, attempts and rate limit; it must be under the stuckAfterMs limit (${stuckAfterMs})`);
    }
  }

  // Shop tools need the shop's data, and a shop proposal acts only after the CEO approves it (ADR 0006).
  const shop = parseShopConfig(c.shop);
  for (const t of tools) {
    if (!t.name.startsWith('shop.')) continue;
    if (!shop) throw new Error(`tool "${t.name}" needs a "shop" section in the company config`);
    if (isProposalTool(t.name) && t.tier !== 3) throw new Error(`tool "${t.name}" is a shop proposal: its tier must be 3 (the CEO approves it)`);
  }

  const config: CompanyConfig = { tools, autoApproveTier2: [...autoApproveTier2], limits, agents, modelOptions, roleNotes, toolSettings, checks: parseChecks(c.checks), pricing: parsePricing(c.pricing), shop };
  buildPolicy(config); // throws on duplicate tools or a bad auto-approve entry
  return config;
}

/**
 * Checks the config against the tools this server can run. An auto-approved
 * tier-2 tool runs during work, and a worker's turn redone after a crash gets
 * new keys, so until pending calls are checkpointed with their keys (ADR
 * 0004) only a tool that dedupes by key may be auto-approved.
 */
export function checkExecutors(config: CompanyConfig, tools: ToolRegistry): void {
  for (const name of config.autoApproveTier2) {
    const executor = tools.get(name);
    if (executor && !executor.dedupesByKey) {
      throw new Error(`"${name}" is auto-approved but cannot detect a repeated call; remove it from autoApproveTier2 (ADR 0004)`);
    }
  }
}

export function buildPolicy(config: CompanyConfig): PolicyEngine {
  return new PolicyEngine({ tools: config.tools, autoApproveTier2: config.autoApproveTier2 });
}

export interface BootstrapReport {
  registered: string[];
  /** Agents in the log whose name, role, model or tools were changed to match the config. */
  updated: string[];
  /** Agents in the log but no longer in the config: tools revoked and paused. Re-adding one leaves it paused for the CEO to resume. */
  retired: string[];
}

/**
 * Brings the agent roster in line with the CEO's config, through engine
 * commands: new agents are registered, changed ones updated (so a revoked
 * tool is revoked), and agents no longer in the config lose all tools and
 * are paused. Fails closed: a kind change stops the boot rather than running
 * with a roster the CEO did not write. Call it inside the server's `run` and
 * throw on failure, so a failed bootstrap writes nothing.
 */
export function bootstrapAgents(engine: WorkflowEngine, config: CompanyConfig): Result<BootstrapReport> {
  const report: BootstrapReport = { registered: [], updated: [], retired: [] };
  // Check everything before emitting anything, so a bad config changes nothing.
  for (const agent of config.agents) {
    const existing = engine.getAgent(agent.id);
    if (existing && existing.kind !== agent.kind) {
      return fail(`agent "${agent.id}" is a ${existing.kind} in the log; config says ${agent.kind}. Kinds cannot change; use a new id.`);
    }
  }
  for (const agent of config.agents) {
    const existing = engine.getAgent(agent.id);
    if (existing) {
      const before = engine.store.size;
      const r = engine.updateAgent(agent.id, { name: agent.name, role: agent.role, model: agent.model, tools: agent.tools });
      if (!r.ok) return fail(`cannot update agent "${agent.id}": ${r.error}`);
      if (engine.store.size > before) report.updated.push(agent.id);
      continue;
    }
    const r = engine.registerAgent(agent);
    if (!r.ok) return fail(`cannot register agent "${agent.id}": ${r.error}`);
    report.registered.push(agent.id);
  }
  // Deleting an agent from the config must take its access away, not leave it running.
  const configured = new Set(config.agents.map((a) => a.id));
  for (const agent of engine.listAgents()) {
    if (configured.has(agent.id)) continue;
    const before = engine.store.size;
    const revoked = engine.updateAgent(agent.id, { tools: [] });
    if (!revoked.ok) return fail(`cannot retire agent "${agent.id}": ${revoked.error}`);
    const paused = engine.pauseAgent(agent.id);
    if (!paused.ok) return fail(`cannot retire agent "${agent.id}": ${paused.error}`);
    if (engine.store.size > before) report.retired.push(agent.id);
  }
  return ok(report);
}
