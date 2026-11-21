import type { EngineEvent, EventStore } from '@ai-company/core';

/**
 * Tokens and cost per agent, for the office (M6). Read from the event log
 * (task.step, task.usage and goal.step carry each model turn's tokens and,
 * since M6, its prompt/output split). Cost uses the CEO's pricing config and
 * the model the agent had when the turn was recorded. Nothing here changes
 * state: it is a view over the log.
 */

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
}
/** Keyed by "<provider>:<model>" (exact) or "<provider>" (any of its models). */
export type Pricing = Readonly<Record<string, Price>>;

export interface Usage {
  tokens: number;
  /** Prompt and output tokens of the turns that recorded a split. */
  input: number;
  output: number;
  /** USD, or null if no recorded turn had a price. */
  cost: number | null;
  /** Tokens of turns whose model has no price: counted, never guessed. */
  unpricedTokens: number;
  /** Some turns had no split and were priced at the higher of the two rates. */
  estimated: boolean;
}
export interface UsageSnapshot {
  agents: Record<string, Usage>;
  total: Omit<Usage, 'input' | 'output'>;
}

export function parsePricing(raw: unknown): Pricing {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('pricing must be an object of { input, output } prices');
  const out: Record<string, Price> = {};
  for (const [key, p] of Object.entries(raw)) {
    const ok = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    if (!p || typeof p !== 'object' || !ok((p as Price).input) || !ok((p as Price).output)) {
      throw new Error(`pricing "${key}": input and output must be non-negative numbers (USD per million tokens)`);
    }
    out[key] = { input: (p as Price).input, output: (p as Price).output };
  }
  return out;
}

export function priceFor(pricing: Pricing, modelRef: string): Price | null {
  if (Object.hasOwn(pricing, modelRef)) return pricing[modelRef];
  const provider = modelRef.split(':')[0];
  return Object.hasOwn(pricing, provider) ? pricing[provider] : null;
}

const STEP_TYPES = new Set(['task.step', 'task.usage', 'goal.step']);
const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);

export class UsageTally {
  private readonly pricing: Pricing;
  private seen = 0;
  private readonly models = new Map<string, string>();
  private readonly agents = new Map<string, Usage>();

  constructor(pricing: Pricing) {
    this.pricing = pricing;
  }

  /** Reads the events appended since the last call. */
  catchUp(store: Pick<EventStore, 'since' | 'size'>): void {
    if (store.size <= this.seen) return;
    for (const e of store.since(this.seen)) this.apply(e);
  }

  private apply(e: EngineEvent): void {
    this.seen = Math.max(this.seen, e.seq);
    const d = (e.data ?? {}) as Record<string, any>;
    if (e.type === 'agent.registered' && typeof d.agent?.model === 'string') this.models.set(d.agent.id ?? e.agentId, d.agent.model);
    if (e.type === 'agent.updated' && typeof d.profile?.model === 'string') this.models.set(e.agentId ?? d.profile.id, d.profile.model);
    if (!STEP_TYPES.has(e.type) || !e.agentId) return;

    const u = this.agents.get(e.agentId) ?? { tokens: 0, input: 0, output: 0, cost: null, unpricedTokens: 0, estimated: false };
    this.agents.set(e.agentId, u);
    const tokens = count(d.tokens);
    const split = typeof d.input === 'number' && typeof d.output === 'number' ? { input: count(d.input), output: count(d.output) } : null;
    u.tokens += tokens;
    if (split) {
      u.input += split.input;
      u.output += split.output;
    }
    const model = this.models.get(e.agentId);
    const price = model ? priceFor(this.pricing, model) : null;
    if (!price) {
      u.unpricedTokens += tokens;
      return;
    }
    const cost = split ? (split.input * price.input + split.output * price.output) / 1e6 : (tokens * Math.max(price.input, price.output)) / 1e6;
    if (!split && tokens > 0) u.estimated = true;
    u.cost = (u.cost ?? 0) + cost;
  }

  snapshot(): UsageSnapshot {
    const agents: Record<string, Usage> = {};
    const total = { tokens: 0, cost: null as number | null, unpricedTokens: 0, estimated: false };
    for (const [id, u] of this.agents) {
      agents[id] = { ...u, cost: u.cost === null ? null : round(u.cost) };
      total.tokens += u.tokens;
      total.unpricedTokens += u.unpricedTokens;
      total.estimated ||= u.estimated;
      if (u.cost !== null) total.cost = (total.cost ?? 0) + u.cost;
    }
    if (total.cost !== null) total.cost = round(total.cost);
    return { agents, total };
  }
}

/** To a millionth of a dollar, so sums of small turns stay exact enough and JSON stays short. */
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;
