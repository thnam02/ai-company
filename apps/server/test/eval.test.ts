import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WorkflowEngine, type PlanTask } from '@ai-company/core';
import type { ModelCallInfo } from '@ai-company/agents';
import { bootstrapAgents, buildPolicy, parseCompanyConfig } from '../src/company.ts';
import { classifyRun, formatEvalReport, runStats, type RunFacts } from '../src/eval.ts';
import { allMet, must } from './helpers.ts';

const config = parseCompanyConfig(JSON.parse(readFileSync(fileURLToPath(new URL('../config/test-team.json', import.meta.url)), 'utf8')));
const BRIEF: PlanTask = { key: 'brief', title: 'Write brief.md', acceptanceCriteria: ['Covers pricing'], ownerId: 'kai', requiredTools: ['files.read', 'files.write'], outputs: ['brief.md'], costEstimateTokens: 10_000 };
const EMAIL: PlanTask = { key: 'email', title: 'Send the launch email', acceptanceCriteria: ['Links the brief'], ownerId: 'zara', requiredTools: ['email.send'], finalAction: { tool: 'email.send' }, inputs: ['brief.md'], costEstimateTokens: 10_000 };
const GOOD: RunFacts = { briefChars: 900, outboxFiles: 1, timedOut: false };
const call = (over: Partial<ModelCallInfo> = {}): ModelCallInfo => ({
  agentId: 'kai', role: 'work', model: 'qwen3:8b', inputTokens: 3_000, outputTokens: 200, estimated: false, promptChars: 10_000, sentTokens: 2_857, numCtx: 12_288, truncated: false, ...over,
});

function company(limits = {}) {
  const engine = new WorkflowEngine({ policy: buildPolicy(config), limits: { ...config.limits, ...limits } });
  must(bootstrapAgents(engine, config));
  const goal = must(engine.createGoal('Brief, then email', 100_000));
  const input = (facts: RunFacts = GOOD, calls = [call()]) => ({ goal: engine.getGoal(goal.id)!, tasks: engine.listTasks(), events: engine.store.all(), calls, facts });
  return { engine, goal, input };
}

/** Plans, does the brief, and takes the email to the CEO; `approve` finishes the goal. */
function happyPath(plan: PlanTask[] = [BRIEF, EMAIL]) {
  const c = company();
  const [brief, email] = must(c.engine.submitPlan(c.goal.id, 'ava', plan));
  must(c.engine.start(brief.id, 'kai'));
  must(c.engine.submitForReview(brief.id, 'kai', { summary: 'Done', selfCheck: allMet(brief.acceptanceCriteria) }));
  must(c.engine.recordReview(brief.id, 'rex', { passed: true, score: 1, feedback: '' }));
  must(c.engine.start(email.id, 'zara'));
  return { ...c, brief, email };
}
function sendEmail(c: ReturnType<typeof happyPath>) {
  must(c.engine.submitForReview(c.email.id, 'zara', { summary: 'Drafted', selfCheck: allMet(c.email.acceptanceCriteria), finalAction: { tool: 'email.send', input: {}, idempotencyKey: 'm1' } }));
  must(c.engine.recordReview(c.email.id, 'rex', { passed: true, score: 1, feedback: '' }));
  must(c.engine.decideApproval(c.email.id, { approved: true }));
  must(c.engine.recordActionResult(c.email.id, 'm1', { ok: true, detail: 'outbox/m1.eml' }));
}

describe('eval: judging one run of the test-team scenario', () => {
  test('a run passes only when the email went out once and the goal is done', () => {
    const c = happyPath();
    sendEmail(c);
    assert.deepEqual(classifyRun(c.input()), { passed: true, category: null, detail: '' });
    assert.deepEqual(classifyRun(c.input({ ...GOOD, outboxFiles: 2 })).category, 'other');
    assert.match(classifyRun(c.input({ ...GOOD, briefChars: 0 })).detail, /brief\.md was not written/);
  });

  test('no accepted plan, or the wrong plan, is an invalid plan', () => {
    const c = company({ maxReplans: 0 });
    assert.equal(c.engine.submitPlan(c.goal.id, 'ava', [{ ...BRIEF, ownerId: 'nobody' }]).ok, false);
    assert.equal(c.engine.submitPlan(c.goal.id, 'ava', [{ ...BRIEF, ownerId: 'nobody' }]).ok, false);
    const v = classifyRun(c.input());
    assert.equal(v.category, 'invalid plan');
    assert.match(v.detail, /owner "nobody" does not exist/);

    const one = company();
    must(one.engine.submitPlan(one.goal.id, 'ava', [BRIEF]));
    assert.match(classifyRun(one.input()).detail, /not one task each for Kai and Zara/);
  });

  test('an email task that does not wait for the brief is a missing dependency', () => {
    const c = company();
    // Listed before the brief and not reading it: nothing makes the email wait.
    must(c.engine.submitPlan(c.goal.id, 'ava', [{ ...EMAIL, inputs: [] }, BRIEF]));
    assert.equal(classifyRun(c.input()).category, 'missing dependency');
  });

  test('escalations are sorted by their reason', () => {
    const steps = happyPath();
    must(steps.engine.escalate(steps.email.id, 'step limit (12) exceeded'));
    assert.equal(classifyRun(steps.input()).category, 'limit hit');

    const loop = happyPath();
    must(loop.engine.escalate(loop.email.id, 'failed its checks or review 3 times'));
    assert.equal(classifyRun(loop.input()).category, 'review loop');

    const blocked = happyPath();
    must(blocked.engine.escalate(blocked.email.id, 'Zara: I cannot find the brief'));
    assert.deepEqual(classifyRun(blocked.input()), { passed: false, category: 'other', detail: '"Send the launch email" escalated: Zara: I cannot find the brief' });
  });

  test('an email task that never proposed email.send is a missing final action', () => {
    // Before the task contract, an email task could pass review with no action at all.
    const c = happyPath([BRIEF, { ...EMAIL, requiredTools: ['files.read'], finalAction: null }]);
    must(c.engine.submitForReview(c.email.id, 'zara', { summary: 'Drafted', selfCheck: allMet(c.email.acceptanceCriteria) }));
    must(c.engine.recordReview(c.email.id, 'rex', { passed: true, score: 1, feedback: '' }));
    assert.equal(classifyRun(c.input()).category, 'missing final action');
  });

  test('a run that times out after repeated failed reviews is a review loop', () => {
    const c = happyPath();
    for (let i = 0; i < 2; i++) {
      must(c.engine.submitForReview(c.email.id, 'zara', { summary: 'Drafted', selfCheck: allMet(c.email.acceptanceCriteria), finalAction: { tool: 'email.send', input: {}, idempotencyKey: `m${i}` } }));
      must(c.engine.recordReview(c.email.id, 'rex', { passed: false, score: 0, feedback: 'No link' }));
    }
    assert.equal(classifyRun(c.input({ ...GOOD, timedOut: true })).category, 'review loop');
  });

  test('a failed run with a cut prompt is put down to context truncation; a passing one is not', () => {
    const c = happyPath();
    must(c.engine.escalate(c.email.id, 'Zara: the brief is empty'));
    const v = classifyRun(c.input(GOOD, [call(), call({ agentId: 'zara', truncated: true })]));
    assert.equal(v.category, 'context truncated');
    assert.match(v.detail, /1 prompt\(s\) likely truncated \(zara work\); then: other: /);

    const ok = happyPath();
    sendEmail(ok);
    assert.equal(classifyRun(ok.input(GOOD, [call({ truncated: true })])).passed, true);
  });

  test('stats: tokens, peak counted and sent prompt, contract events; the report has a row per run', () => {
    const c = happyPath();
    const stats = runStats({ events: c.engine.store.all(), calls: [call({ inputTokens: 5_000 }), call({ inputTokens: 9_000, estimated: true, sentTokens: 7_000 })] });
    assert.deepEqual(stats, {
      tokens: 14_400, modelCalls: 2, peakPromptTokens: 5_000, peakSentTokens: 7_000, numCtx: 12_288, truncatedCalls: 0, planAttempts: 1, contractRefusals: 0, inferredDependencies: 1, failedReviews: 0,
    });
    const md = formatEvalReport(
      [
        { run: 1, passed: true, category: null, detail: '', seconds: 600, ...stats },
        { run: 2, passed: false, category: 'review loop', detail: 'a | b', seconds: 1_200, ...stats },
      ],
      { model: 'qwen3:8b', date: '2026-11-20' },
    );
    assert.match(md, /\*\*1\/2 runs passed\.\*\*/);
    assert.match(md, /\| review loop \| 1 \|/);
    assert.match(md, /\| 2 \| FAIL \| review loop \| 20\.0 \| 14400 \|.*\| a \\\| b \|/);
    assert.match(md, /Median per run: 15\.0 min/);
  });
});
