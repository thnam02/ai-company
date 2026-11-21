import type { EngineEvent, Goal, Task } from '@ai-company/core';
import type { ModelCallInfo } from '@ai-company/agents';

/**
 * The test-team eval: what one live run of the M3b scenario (brief by Kai,
 * then a launch email by Zara for CEO approval) achieved, and if it failed,
 * why. Pure: the eval script gathers the inputs, this only judges them.
 */
export const FAILURE_CATEGORIES = ['invalid plan', 'missing dependency', 'missing final action', 'review loop', 'limit hit', 'context truncated', 'other'] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/** Measured outside the engine by whoever ran the agents. */
export interface RunFacts {
  /** Characters in workspace/brief.md, 0 if it is missing. */
  briefChars: number;
  /** Files in workspace/outbox after the CEO approved. */
  outboxFiles: number;
  /** The run did not settle in time. */
  timedOut: boolean;
  /** An error that stopped the run (thrown by the harness, not the agents). */
  error?: string;
}

export interface RunInput {
  goal: Goal;
  tasks: readonly Task[];
  events: readonly EngineEvent[];
  calls: readonly ModelCallInfo[];
  facts: RunFacts;
}

export interface RunVerdict {
  passed: boolean;
  category: FailureCategory | null;
  detail: string;
}

export interface RunStats {
  tokens: number;
  modelCalls: number;
  /** The largest prompt the model counted (Ollama's prompt_eval_count). */
  peakPromptTokens: number;
  /** The largest prompt sent, estimated from its characters. */
  peakSentTokens: number;
  numCtx: number | null;
  truncatedCalls: number;
  planAttempts: number;
  contractRefusals: number;
  inferredDependencies: number;
  failedReviews: number;
}

const LIMIT = /step limit|token limit|time limit|budget/;
const REVIEW_LOOP = /failed its checks or review \d+ times/;

/** The first thing that went wrong, in the order the scenario runs. */
function judge({ goal, tasks, events, facts }: RunInput): RunVerdict {
  const fail = (category: FailureCategory, detail: string): RunVerdict => ({ passed: false, category, detail });
  const count = (type: string) => events.filter((e) => e.type === type).length;

  if (facts.error) return fail('other', `harness error: ${facts.error}`);
  if (!events.some((e) => e.type === 'plan.accepted')) {
    const rejected = events.filter((e) => e.type === 'plan.rejected').at(-1);
    const why = rejected ? String((rejected.data as { errors?: string[] })?.errors?.[0] ?? '') : '';
    return fail(goal.status === 'escalated' ? 'invalid plan' : 'other', goal.status === 'escalated' ? `no plan accepted (${goal.escalationReason ?? ''}); last error: ${why}` : 'no plan accepted before the time limit');
  }
  const kai = tasks.filter((t) => t.ownerId === 'kai');
  const zara = tasks.filter((t) => t.ownerId === 'zara');
  if (tasks.length !== 2 || kai.length !== 1 || zara.length !== 1) {
    return fail('invalid plan', `plan is not one task each for Kai and Zara: ${tasks.map((t) => `${t.ownerId}: ${t.title}`).join('; ')}`);
  }
  const [brief, email] = [kai[0], zara[0]];
  if (![...email.dependsOn, ...(email.after ?? [])].includes(brief.id)) return fail('missing dependency', `"${email.title}" does not depend on "${brief.title}"`);
  const seq = (type: string, taskId: string) => events.find((e) => e.type === type && e.taskId === taskId)?.seq;
  const started = seq('task.started', email.id);
  const briefDone = seq('task.done', brief.id);
  if (started !== undefined && (briefDone === undefined || started < briefDone)) return fail('missing dependency', 'Zara started before the brief was done');

  for (const t of [brief, email]) {
    if (t.state !== 'escalated' && t.state !== 'cancelled') continue;
    const reason = t.escalationReason ?? t.state;
    if (LIMIT.test(reason)) return fail('limit hit', `"${t.title}": ${reason}`);
    if (REVIEW_LOOP.test(reason)) return fail('review loop', `"${t.title}": ${reason}`);
    if (t === email && /finalAction/.test(reason)) return fail('missing final action', `"${t.title}": ${reason}`);
    return fail('other', `"${t.title}" ${t.state}: ${reason}`);
  }
  if (goal.status === 'escalated') {
    const reason = goal.escalationReason ?? '';
    if (/never reached the CEO/.test(reason)) return fail('missing final action', reason);
    if (LIMIT.test(reason)) return fail('limit hit', reason);
    return fail('other', `goal escalated: ${reason}`);
  }
  if (facts.timedOut) {
    const where = tasks.map((t) => `${t.ownerId} ${t.state}`).join(', ');
    if (count('review.failed') + count('checks.failed') >= 2) return fail('review loop', `timed out after ${count('review.failed')} failed reviews and ${count('checks.failed')} failed check runs (${where})`);
    return fail('other', `timed out (${where})`);
  }
  if (email.finalAction?.tool !== 'email.send' || !events.some((e) => e.type === 'approval.requested' && e.taskId === email.id)) {
    return fail('missing final action', `"${email.title}" ended ${email.state} without proposing email.send`);
  }
  for (const t of [brief, email]) if (!events.some((e) => e.type === 'review.passed' && e.taskId === t.id)) return fail('other', `"${t.title}" was never passed by the reviewer`);
  if (facts.briefChars <= 200) return fail('other', facts.briefChars ? `brief.md has only ${facts.briefChars} characters` : 'brief.md was not written');
  if (!email.actionResult?.ok || facts.outboxFiles !== 1) return fail('other', `after approval: action ${email.actionResult ? (email.actionResult.ok ? 'ok' : 'failed') : 'not run'}, ${facts.outboxFiles} file(s) in the outbox`);
  if (goal.status !== 'done') return fail('other', `goal is ${goal.status}, not done`);
  return { passed: true, category: null, detail: '' };
}

/** A failed run in which the model saw a cut prompt is put down to that: the other symptoms may follow from it. */
export function classifyRun(input: RunInput): RunVerdict {
  const verdict = judge(input);
  const cut = input.calls.filter((c) => c.truncated);
  if (verdict.passed || !cut.length) return verdict;
  const who = [...new Set(cut.map((c) => `${c.agentId} ${c.role}`))].join(', ');
  return { passed: false, category: 'context truncated', detail: `${cut.length} prompt(s) likely truncated (${who}); then: ${verdict.category}: ${verdict.detail}` };
}

export function runStats({ events, calls }: Pick<RunInput, 'events' | 'calls'>): RunStats {
  const count = (type: string) => events.filter((e) => e.type === type).length;
  const counted = calls.filter((c) => !c.estimated);
  return {
    tokens: calls.reduce((n, c) => n + c.inputTokens + c.outputTokens, 0),
    modelCalls: calls.length,
    peakPromptTokens: Math.max(0, ...counted.map((c) => c.inputTokens)),
    peakSentTokens: Math.max(0, ...calls.map((c) => c.sentTokens)),
    numCtx: calls.reduce<number | null>((n, c) => (c.numCtx === null ? n : Math.max(n ?? 0, c.numCtx)), null),
    truncatedCalls: calls.filter((c) => c.truncated).length,
    planAttempts: count('plan.accepted') + count('plan.rejected'),
    contractRefusals: count('task.contract_failed'),
    inferredDependencies: count('plan.dependency_added'),
    failedReviews: count('review.failed'),
  };
}

export interface EvalRun extends RunVerdict, RunStats {
  run: number;
  seconds: number;
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 300);

export function formatEvalReport(runs: readonly EvalRun[], meta: { model: string; date: string; ollamaUrl?: string; logDir?: string }): string {
  const passed = runs.filter((r) => r.passed).length;
  const lines = [
    `## Eval: the test team on ${meta.model} (${meta.date})`,
    '',
    `**${passed}/${runs.length} runs passed.** Scenario: Ava plans a brief (Kai) and a launch email (Zara); Rex reviews both; the CEO approves the email; exactly one email lands in the outbox and the goal is done.`,
    '',
    '| Failure category | Runs |',
    '| --- | ---: |',
    ...FAILURE_CATEGORIES.map((c) => `| ${c} | ${runs.filter((r) => r.category === c).length} |`),
    '',
    '| Run | Result | Category | Time (min) | Tokens | Model calls | Peak prompt_eval_count | Peak sent (est.) | num_ctx | Truncated | Plans | Refusals | Deps added | Failed reviews | Detail |',
    '| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...runs.map((r) =>
      [
        r.run,
        r.passed ? 'pass' : 'FAIL',
        r.category ?? '',
        (r.seconds / 60).toFixed(1),
        r.tokens,
        r.modelCalls,
        r.peakPromptTokens,
        r.peakSentTokens,
        r.numCtx ?? '',
        r.truncatedCalls,
        r.planAttempts,
        r.contractRefusals,
        r.inferredDependencies,
        r.failedReviews,
        cell(r.detail),
      ].join(' | '),
    ).map((row) => `| ${row} |`),
    '',
    `Median per run: ${(median(runs.map((r) => r.seconds)) / 60).toFixed(1)} min, ${median(runs.map((r) => r.tokens))} tokens. Peak prompt_eval_count over all runs: ${Math.max(0, ...runs.map((r) => r.peakPromptTokens))}${runs[0]?.numCtx ? ` of num_ctx ${runs[0].numCtx}` : ''}.`,
    '',
    'Columns: *Plans* is plan attempts (accepted + rejected); *Refusals* is submissions refused for a missing or wrong final action; *Deps added* is dependencies the engine inferred (from inputs, from file names in titles and criteria, and "starts after" for a final action); *Truncated* is model calls whose prompt was likely cut (sent size over num_ctx, or counted tokens far below what was sent).',
    ...(meta.logDir ? ['', `Per-run agent logs and event logs: \`${meta.logDir}\`.`] : []),
  ];
  return lines.join('\n') + '\n';
}
