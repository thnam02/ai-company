/**
 * Core domain types for the AI Company control plane.
 *
 * Rule of thumb: LLM agents only ever *propose* (plans, tool calls, outputs,
 * reviews). The WorkflowEngine — plain deterministic code — decides.
 */

/** Lifecycle of a task. See docs/architecture.md § Task lifecycle. */
export type TaskState =
  | 'planned'
  | 'assigned'
  | 'working'
  | 'review'
  | 'awaiting_approval'
  | 'done'
  | 'escalated'
  | 'cancelled';

/**
 * Risk tier of a tool.
 * 0 = read · 1 = internal write · 2 = external but reversible · 3 = irreversible or costs money
 */
export type RiskTier = 0 | 1 | 2 | 3;

/** How one model turn's tokens split into prompt (input) and output, so a price per kind can be applied (M6). */
export interface TokenSplit {
  input: number;
  output: number;
}

/** What kind of agent this is. Only workers may call real-world tools or own tasks. */
export type AgentKind = 'orchestrator' | 'worker' | 'reviewer';

export interface AgentProfile {
  id: string;
  name: string;
  kind: AgentKind;
  /** Role template name, e.g. "backend-engineer". */
  role: string;
  /** Model id, e.g. "claude-sonnet-5-5". */
  model: string;
  /** Tool allowlist for this agent. Anything not listed is denied. */
  tools: string[];
  paused: boolean;
  /** Set by the circuit breaker; only the CEO can un-bench. */
  benched: boolean;
}

export interface ToolSpec {
  name: string;
  tier: RiskTier;
  description?: string;
}

export interface Limits {
  /** Max agent steps (model turns) per task before escalation. */
  maxSteps: number;
  /** Max tokens one task may consume before escalation. */
  maxTokensPerTask: number;
  /** Max wall-clock time a task may spend in `working`. */
  maxWallMs: number;
  /** Failed reviews / rejected approvals allowed before escalation. */
  maxReviewAttempts: number;
  /** Identical tool calls in a row that count as a loop. */
  repeatedCallLimit: number;
  /** No activity for this long while `working` = stuck. */
  stuckAfterMs: number;
  /** Consecutive escalations before an agent is benched. */
  circuitBreakerEscalations: number;
  /** Goal budget fraction that triggers a warning. */
  budgetWarnAt: number;
  /** Rejected plans allowed after the first one before the goal is escalated. */
  maxReplans: number;
}

/**
 * open: waiting for a plan · planned: a plan was accepted · escalated: the CEO
 * must step in · closed: the CEO closed an escalated goal (nothing more runs).
 */
export type GoalStatus = 'open' | 'planned' | 'done' | 'escalated' | 'closed';

export interface Goal {
  id: string;
  text: string;
  budgetTokens: number;
  spentTokens: number;
  warned: boolean;
  status: GoalStatus;
  planRejections: number;
  escalationReason: string | null;
}

/** Outcome of executing a tool call or a released final action, recorded once. */
export interface ActionResult {
  ok: boolean;
  /** Short, credential-free text: the tool's output or the reason it failed. */
  detail: string;
  /** How many times the gateway tried it (retries after transient errors). */
  attempts?: number;
}

/** An action that has a real-world effect, executed by the tool gateway. */
export interface ProposedAction {
  tool: string;
  input: unknown;
  /** Unique per real-world effect; the gateway must never execute a key twice. */
  idempotencyKey: string;
}

export interface FinalAction extends ProposedAction {
  /** Decided by policy at submit time: tier-3 (or non-auto tier-2) actions need the CEO. */
  needsApproval: boolean;
}

/** One deterministic check of a submission (M5), run by the gateway before review. */
export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface Task {
  id: string;
  goalId: string;
  title: string;
  acceptanceCriteria: string[];
  requiredTools: string[];
  /** Tasks whose results this one uses: each must be done before it starts. */
  dependsOn: string[];
  /** Tasks this one starts after, without using their results (a final action waits for the earlier work): done or cancelled. */
  after: string[];
  costEstimateTokens: number;
  ownerId: string;
  state: TaskState;
  steps: number;
  tokens: number;
  startedAt: number | null;
  lastActivityAt: number | null;
  reviewAttempts: number;
  summary: string | null;
  /** Workspace paths the submitted work produced, shown to the reviewer. */
  artifacts: string[];
  finalAction: FinalAction | null;
  /** Set once the released final action has been executed (or given up on). */
  actionResult: ActionResult | null;
  lastFeedback: string | null;
  escalationReason: string | null;
  /** Automated checks of the current submission; null until they run. */
  checkResults: CheckResult[] | null;
  /** sha256 of each artifact as the checks read it; a review is of exactly these files. */
  checkedFiles: Record<string, string> | null;
  /** How many times the work was submitted; names the submission a check run is for. */
  submissions: number;
  /** Times this submission's files changed during review and were checked again. */
  checkResets: number;
  /** Workspace files the task reads, from the plan (normalised paths). */
  inputs: string[];
  /** Workspace files the task must produce, from the plan; every submission includes them. */
  outputs: string[];
  /** The action the plan says this task must propose, and whether it needs the CEO's approval. Null: none declared. */
  plannedAction: { tool: string; needsApproval: boolean } | null;
  /** Its final action reached the CEO (approval.requested). */
  approvalRequested: boolean;
}

/** Every state change is one of these, appended to the event log. */
export interface EngineEvent {
  seq: number;
  at: number;
  type: string;
  goalId?: string;
  taskId?: string;
  agentId?: string;
  // Event payloads are plain JSON; the reducer in engine.ts knows each shape.
  data?: Record<string, any>;
}

export type NewEvent = Omit<EngineEvent, 'seq'>;

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = <T = never>(error: string): Result<T> => ({ ok: false, error });
