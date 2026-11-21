import type { AgentProfile, Goal } from './types.ts';
import type { PolicyEngine } from './policy.ts';

/** One task as proposed by the orchestrator. `key` is local to the plan. */
export interface PlanTask {
  key: string;
  title: string;
  acceptanceCriteria: string[];
  ownerId: string;
  requiredTools: string[];
  dependsOn?: string[];
  /** Set by the engine, never by the planner: tasks this one starts after (done or cancelled), without using their results. */
  after?: string[];
  costEstimateTokens: number;
  /** Workspace files the task reads: files that exist, or other tasks' outputs (which become dependencies). */
  inputs?: string[];
  /** Workspace files the task must produce; the automated checks confirm they exist. */
  outputs?: string[];
  /** The action the task must propose for approval, or null for none. Required for a tool that needs approval. */
  finalAction?: { tool: string } | null;
}

export interface PlanContext {
  goal: Goal;
  agents: ReadonlyMap<string, AgentProfile>;
  policy: PolicyEngine;
  /** Path keys (`pathKey`) of the plan's inputs that exist in the workspace. The server looks; the engine does no I/O. */
  existingFiles?: ReadonlySet<string>;
  /** Why a declared output cannot be produced (in the outbox, a folder, ...), by path key. The server looks. */
  outputProblems?: ReadonlyMap<string, string>;
  /** Workspace folders no task writes to, with why (the outbox): a criterion asking for a file there can never be met. */
  reservedFolders?: ReadonlyMap<string, string>;
}

export const MAX_PLAN_PATHS = 20;
/** More tasks than any plan needs; it also bounds the dependency-graph walks. */
export const MAX_PLAN_TASKS = 50;
const PATH_HINT = 'paths are relative to the workspace (notes/idea.md, not workspace/notes/idea.md, /abs or ../up)';

/**
 * A workspace-relative path in one form ("notes/idea.md"), or null if it is
 * not one: absolute, leading outside, empty or the whole workspace.
 */
export function normalizePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/\\/g, '/');
  if (!s || s.length > 300 || /[\u0000-\u001f\u007f]/.test(s) || s.startsWith('/') || /^[a-z]:/i.test(s)) return null;
  const parts = s.split('/').filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return parts.join('/');
}

/**
 * The form two paths are compared in: the workspace may be on a file system
 * that ignores case and Unicode normalisation (macOS), so "BRIEF.md" and
 * "brief.md" are the same file. Being stricter on other systems is safe.
 */
export function pathKey(raw: unknown): string | null {
  const p = normalizePath(raw);
  return p === null ? null : p.normalize('NFC').toLowerCase();
}

const pathKeys = (raw: unknown): string[] => (Array.isArray(raw) ? raw.map(pathKey).filter((p): p is string => p !== null) : []);
const isTask = (t: unknown): t is PlanTask => !!t && typeof t === 'object' && !Array.isArray(t);
const clip = (p: unknown) => {
  const s = String(p).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
};

/** True if `text` (lowercased) names the file `key` as a whole path, not as part of a longer one. */
function names(text: string, key: string): boolean {
  for (let i = text.indexOf(key); i >= 0; i = text.indexOf(key, i + 1)) {
    const before = text[i - 1] ?? ' ';
    const after = text.slice(i + key.length, i + key.length + 2);
    if (/[a-z0-9_\-/.]/.test(before)) continue;
    if (after && (/^[a-z0-9_\-/]/.test(after) || /^\.[a-z0-9]/.test(after))) continue;
    return true;
  }
  return false;
}

export interface AddedDependency {
  key: string;
  dependsOn: string;
  /** The file that links them, if a file does. */
  input?: string;
  /**
   * How it was found: the task lists the file in its inputs (no `via`), names
   * it in its title or criteria (`mention`), or ends in an approval action
   * and so waits for the work listed before it (`order`).
   */
  via?: 'mention' | 'order';
}

/**
 * Dependencies the plan left out: a task that reads another task's output
 * must wait for it. A task reads it if it lists it in its inputs, or names
 * the file (a path with a "." or "/") in its title or acceptance criteria
 * ("The email references brief.md"). A mention counts only for a producer
 * listed earlier in the plan (plans list work in order, and two tasks that
 * name each other's files must not both wait), and never closes a cycle.
 *
 * A task that ends in a declared finalAction (an email, a deploy: an action
 * that needs the CEO's approval) is the outward step for the work listed
 * before it, so it waits for every earlier task too, unless that would close
 * a cycle. A plan that forgot "the email comes after the brief" still sends
 * the email last. These go in `after`, not `dependsOn`: the email does not
 * use an unrelated task, so cancelling that task must not block it.
 * Returns the plan with the dependencies added, and what was added.
 * Any `after` the planner sent is dropped: only the engine sets it.
 */
export function inferDependencies(plan: readonly PlanTask[]): { plan: PlanTask[]; added: AddedDependency[] } {
  if (plan.length > MAX_PLAN_TASKS) return { plan: [...plan], added: [] };
  const producer = new Map<string, string>();
  const spelled = new Map<string, string>();
  for (const t of plan) {
    if (!isTask(t) || !Array.isArray(t.outputs)) continue;
    for (const raw of t.outputs.slice(0, MAX_PLAN_PATHS)) {
      const out = pathKey(raw);
      if (out !== null && !producer.has(out)) {
        producer.set(out, t.key);
        spelled.set(out, normalizePath(raw)!);
      }
    }
  }
  // A malformed task or dependency list is left for validatePlan to reject.
  const usable = (t: unknown): t is PlanTask => isTask(t) && (t.dependsOn === undefined || (Array.isArray(t.dependsOn) && t.dependsOn.length <= MAX_PLAN_TASKS));
  const deps = new Map<PlanTask, string[]>();
  for (const t of plan) if (usable(t)) deps.set(t, [...(t.dependsOn ?? [])]);
  const added: AddedDependency[] = [];

  for (const [t, list] of deps) {
    for (const raw of Array.isArray(t.inputs) ? t.inputs.slice(0, MAX_PLAN_PATHS) : []) {
      const from = producer.get(pathKey(raw) ?? '');
      if (from !== undefined && from !== t.key && !list.includes(from)) {
        list.push(from);
        added.push({ key: t.key, dependsOn: from, input: normalizePath(raw)! });
      }
    }
  }

  const byKey = new Map([...deps.keys()].map((t) => [t.key, t]));
  const after = new Map<PlanTask, string[]>();
  const position = new Map(plan.map((t, i) => [isTask(t) ? t.key : undefined, i]));
  // Iterative, so no plan shape can overflow the stack.
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const todo = [from];
    while (todo.length) {
      const k = todo.pop()!;
      if (k === to) return true;
      if (seen.has(k)) continue;
      seen.add(k);
      const t = byKey.get(k);
      if (t) for (const d of [...(deps.get(t) ?? []), ...(after.get(t) ?? [])]) todo.push(d);
    }
    return false;
  };
  for (const [t, list] of deps) {
    const text = [t.title, ...(Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : [])].filter((x): x is string => typeof x === 'string').join('\n').normalize('NFC').toLowerCase();
    for (const [out, from] of producer) {
      const earlier = (position.get(from) ?? Infinity) < (position.get(t.key) ?? -1);
      if (from === t.key || list.includes(from) || !earlier || !/[./]/.test(out) || !names(text, out) || reaches(from, t.key)) continue;
      list.push(from);
      added.push({ key: t.key, dependsOn: from, input: spelled.get(out)!, via: 'mention' });
    }
  }

  for (const [t, list] of deps) {
    const fa = t.finalAction;
    if (!fa || typeof fa !== 'object' || typeof fa.tool !== 'string') continue;
    const mine = position.get(t.key) ?? -1;
    const waits: string[] = [];
    after.set(t, waits);
    for (const other of deps.keys()) {
      if (other === t || (position.get(other.key) ?? Infinity) >= mine || list.includes(other.key) || waits.includes(other.key) || reaches(other.key, t.key)) continue;
      waits.push(other.key);
      added.push({ key: t.key, dependsOn: other.key, via: 'order' });
    }
  }

  const full = plan.map((t) => {
    if (!usable(t)) return t;
    const { after: _ignored, ...rest } = t;
    const waits = after.get(t) ?? [];
    return { ...rest, dependsOn: deps.get(t)!, ...(waits.length ? { after: waits } : {}) };
  });
  return { plan: full, added };
}

/**
 * Gate 1: plan validation. Returns a list of problems (empty = valid).
 * The orchestrator's plan is rejected — and it must re-plan — if any check fails.
 */
export function validatePlan(plan: readonly PlanTask[], ctx: PlanContext): string[] {
  const errors: string[] = [];
  if (!Array.isArray(plan) || plan.length === 0) return ['plan has no tasks'];
  if (plan.length > MAX_PLAN_TASKS) return [`plan has ${plan.length} tasks; make at most ${MAX_PLAN_TASKS}`];

  // Shape first: a model can send anything, and the checks below assume lists and strings.
  const shape: string[] = [];
  plan.forEach((t, i) => {
    if (!isTask(t)) return void shape.push(`task ${i + 1} is not an object`);
    const label = typeof t.key === 'string' && t.key ? `task "${clip(t.key)}"` : `task ${i + 1}`;
    if (typeof t.key !== 'string') shape.push(`${label} needs a string key`);
    for (const f of ['title', 'ownerId'] as const) if (typeof t[f] !== 'string') shape.push(`${label} ${f} must be a string`);
    for (const f of ['acceptanceCriteria', 'requiredTools'] as const) if (!Array.isArray(t[f])) shape.push(`${label} ${f} must be a list`);
    for (const f of ['dependsOn', 'inputs', 'outputs'] as const) if (t[f] !== undefined && !Array.isArray(t[f])) shape.push(`${label} ${f} must be a list`);
    if (Array.isArray(t.requiredTools) && t.requiredTools.some((x: unknown) => typeof x !== 'string')) shape.push(`${label} requiredTools must be tool names`);
    if (Array.isArray(t.dependsOn) && t.dependsOn.some((x: unknown) => typeof x !== 'string')) shape.push(`${label} dependsOn must be task keys`);
    if (Array.isArray(t.dependsOn) && t.dependsOn.length > MAX_PLAN_TASKS) shape.push(`${label} dependsOn has ${t.dependsOn.length} entries; a plan has at most ${MAX_PLAN_TASKS} tasks`);
  });
  if (shape.length) return shape;

  const keys = new Set<string>();
  for (const t of plan) {
    const label = `task "${t.key}"`;
    if (!t.key) errors.push('a task has no key');
    else if (keys.has(t.key)) errors.push(`duplicate task key "${t.key}"`);
    keys.add(t.key);

    if (!t.title?.trim()) errors.push(`${label} has no title`);
    if (!Array.isArray(t.acceptanceCriteria) || t.acceptanceCriteria.filter((c: string) => typeof c === 'string' && c.trim()).length === 0) {
      errors.push(`${label} has no acceptance criteria`);
    } else {
      // A reviewer judges each criterion once; blank or repeated ones cannot be judged.
      if (t.acceptanceCriteria.some((c: unknown) => typeof c !== 'string' || !c.trim())) errors.push(`${label} has a blank acceptance criterion`);
      const seen = new Set<string>();
      for (const c of t.acceptanceCriteria) {
        // The same normalisation the reviewer's rubric matching uses.
        const k = typeof c === 'string' ? c.trim().toLowerCase().replace(/\s+/g, ' ') : '';
        if (k && seen.has(k)) errors.push(`${label} repeats the acceptance criterion "${c.trim()}"`);
        seen.add(k);
      }
    }
    for (const [folder, why] of ctx.reservedFolders ?? []) {
      const pattern = new RegExp(`(^|[^a-z0-9_.-])${folder.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`);
      const asks = (Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : []).find((c: unknown) => typeof c === 'string' && pattern.test(c.toLowerCase()));
      if (asks) errors.push(`${label} acceptance criterion "${clip(asks)}" asks for a file in ${folder}/, which no task can meet: ${why}. Judge the content instead (e.g. "The email names the brief (brief.md)")`);
    }
    if (!Number.isFinite(t.costEstimateTokens) || t.costEstimateTokens <= 0) {
      errors.push(`${label} needs a positive cost estimate`);
    }

    const owner = ctx.agents.get(t.ownerId);
    if (!owner) {
      errors.push(`${label} owner "${t.ownerId}" does not exist`);
    } else {
      if (owner.kind !== 'worker') errors.push(`${label} owner ${owner.name} is a ${owner.kind}, not a worker`);
      if (owner.benched) errors.push(`${label} owner ${owner.name} is benched`);
      for (const tool of t.requiredTools ?? []) {
        if (!ctx.policy.hasTool(tool)) errors.push(`${label} requires unknown tool "${tool}"`);
        else if (!owner.tools.includes(tool)) errors.push(`${label} owner ${owner.name} lacks tool "${tool}"`);
      }
      // The task contract: an action that needs the CEO's approval is the task's declared finalAction.
      const needsApproval = (t.requiredTools ?? []).filter((tool: string) => ctx.policy.hasTool(tool) && ctx.policy.check(owner, tool).kind === 'needs_approval');
      if (needsApproval.length > 1) errors.push(`${label} requires more than one tool that needs approval (${needsApproval.join(', ')}); make one task per action`);
      else if (needsApproval.length === 1 && t.finalAction?.tool !== needsApproval[0]) {
        errors.push(`${label} requires "${needsApproval[0]}", which needs the CEO's approval: declare it as the task's finalAction ({"tool": "${needsApproval[0]}"})`);
      }
      // Only an action that waits for approval can be a finalAction: the worker calls the others itself.
      const fa = t.finalAction?.tool;
      if (typeof fa === 'string' && ctx.policy.hasTool(fa) && owner.tools.includes(fa) && ctx.policy.check(owner, fa).kind === 'allow') {
        errors.push(`${label} finalAction "${fa}" does not need the CEO's approval: the worker calls it during the task, so set finalAction to null`);
      }
    }
    if (t.finalAction !== undefined && t.finalAction !== null) {
      if (typeof t.finalAction !== 'object' || typeof t.finalAction.tool !== 'string') errors.push(`${label} finalAction must be {"tool": "<tool>"} or null`);
      else if (!(t.requiredTools ?? []).includes(t.finalAction.tool)) errors.push(`${label} finalAction "${t.finalAction.tool}" is not in its requiredTools`);
    }
    for (const field of ['inputs', 'outputs'] as const) {
      const list = t[field];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.length > MAX_PLAN_PATHS) {
        errors.push(`${label} ${field} must be a list of up to ${MAX_PLAN_PATHS} workspace paths`);
        continue;
      }
      for (const p of list) if (normalizePath(p) === null) errors.push(`${label} has an invalid ${field.slice(0, -1)} "${clip(p)}": ${PATH_HINT}`);
    }
    for (const p of Array.isArray(t.outputs) ? t.outputs : []) {
      const problem = ctx.outputProblems?.get(pathKey(p) ?? '');
      if (problem) errors.push(`${label} output "${clip(p)}": ${problem}`);
    }
  }

  // Each output has one producer, so a read of it knows which task to wait for.
  const producer = new Map<string, string>();
  for (const t of plan) {
    for (const out of new Set(pathKeys(t.outputs))) {
      const other = producer.get(out);
      if (other !== undefined) errors.push(`output "${out}" is declared by both task "${other}" and task "${t.key}"`);
      else producer.set(out, t.key);
    }
  }
  for (const t of plan) {
    for (const raw of Array.isArray(t.inputs) ? t.inputs : []) {
      const input = pathKey(raw);
      if (input === null) continue;
      const from = producer.get(input);
      if ((from === undefined || from === t.key) && !ctx.existingFiles?.has(input)) {
        errors.push(`task "${t.key}" reads "${normalizePath(raw)}", which is neither a file in the workspace nor another task's output (${PATH_HINT})`);
      }
    }
  }

  for (const t of plan) {
    for (const dep of t.dependsOn ?? []) {
      if (dep === t.key) errors.push(`task "${t.key}" depends on itself`);
      else if (!keys.has(dep)) errors.push(`task "${t.key}" depends on unknown task "${dep}"`);
    }
  }

  const cycle = findCycle(plan);
  if (cycle) errors.push(`dependency cycle: ${cycle.join(' -> ')}`);

  const total = plan.reduce((sum, t) => sum + (Number.isFinite(t.costEstimateTokens) ? t.costEstimateTokens : 0), 0);
  const remaining = ctx.goal.budgetTokens - ctx.goal.spentTokens;
  // Give a target that stays reachable: each re-plan spends tokens, so "at most the remaining budget" moves away (eval run 8).
  if (total > remaining && Math.floor(remaining / 2) < 1) errors.push(`plan estimate ${total} tokens exceeds remaining goal budget ${remaining}: the budget is spent`);
  else if (total > remaining) {
    errors.push(`plan estimate ${total} tokens exceeds remaining goal budget ${remaining}: lower the costEstimateTokens so they add up to at most ${Math.floor(remaining / 2)}, half of what is left, so reviews and rework fit`);
  }

  return errors;
}

function findCycle(plan: readonly PlanTask[]): string[] | null {
  const deps = new Map(plan.map((t) => [t.key, (t.dependsOn ?? []).filter((d) => d !== t.key)]));
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  const visit = (key: string): string[] | null => {
    if (state.get(key) === 'done') return null;
    if (state.get(key) === 'visiting') return [...stack.slice(stack.indexOf(key)), key];
    state.set(key, 'visiting');
    stack.push(key);
    for (const d of deps.get(key) ?? []) {
      if (!deps.has(d)) continue;
      const found = visit(d);
      if (found) return found;
    }
    stack.pop();
    state.set(key, 'done');
    return null;
  };

  for (const key of deps.keys()) {
    const found = visit(key);
    if (found) return found;
  }
  return null;
}
