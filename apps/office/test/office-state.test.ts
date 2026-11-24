import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildModel, deptFor, describeEvent, formatCost, toastFor } from '../office-state.js';

const AGENTS = [
  { id: 'ava', name: 'Ava', kind: 'orchestrator', role: 'chief-of-staff', model: 'ollama:qwen3:8b', tools: [], paused: false, benched: false },
  { id: 'kai', name: 'Kai', kind: 'worker', role: 'researcher', model: 'ollama:qwen3:8b', tools: ['files.read', 'files.write'], paused: false, benched: false },
  { id: 'zara', name: 'Zara', kind: 'worker', role: 'writer', model: 'ollama:qwen3:8b', tools: ['files.read', 'email.send'], paused: false, benched: false },
  { id: 'rex', name: 'Rex', kind: 'reviewer', role: 'reviewer', model: 'ollama:qwen3:8b', tools: [], paused: false, benched: false },
];
const task = (over: Record<string, unknown>) => ({
  id: 't1', goalId: 'g1', title: 'Write brief.md', acceptanceCriteria: ['Covers pricing'], ownerId: 'kai', state: 'working', steps: 2, tokens: 3_000,
  dependsOn: [], after: [], finalAction: null, escalationReason: null, lastFeedback: null, summary: null, ...over,
});
const GOAL = { id: 'g1', text: 'Brief, then email', budgetTokens: 100_000, spentTokens: 4_000, status: 'planned', escalationReason: null };
const state = (over: Record<string, unknown> = {}) => ({
  seq: 40, companyPaused: false, agents: AGENTS, goals: [GOAL], tasks: [], usage: { agents: {}, total: { tokens: 0, cost: null, unpricedTokens: 0, estimated: false } }, pricing: {}, ...over,
});
const EMAIL = { tool: 'email.send', input: { to: 'team@example.com', subject: 'We launched', body: 'Hi team, see the brief (brief.md).' }, idempotencyKey: 'k1' };

describe('the office view model (M6): what the office shows comes from the server', () => {
  test('agents sit in a department chosen from their kind and role', () => {
    assert.equal(deptFor(AGENTS[0]), 'exec');
    assert.equal(deptFor({ kind: 'worker', role: 'backend-engineer' }), 'eng');
    assert.equal(deptFor({ kind: 'worker', role: 'writer' }), 'mkt');
    assert.equal(deptFor({ kind: 'worker', role: 'growth-marketer' }), 'mkt');
    assert.equal(deptFor({ kind: 'worker', role: 'account-executive' }), 'sales');
    assert.equal(deptFor({ kind: 'worker', role: 'support-lead' }), 'sup');
    assert.equal(deptFor({ kind: 'worker', role: 'researcher' }), 'lib');
    assert.equal(deptFor({ kind: 'reviewer', role: 'reviewer' }), 'lib');
    assert.equal(deptFor({ kind: 'worker', role: 'something-new' }), 'lib');
    // The shop team (ADR 0006).
    assert.deepEqual(['shop-analyst', 'shop-growth', 'shop-content', 'shop-support'].map((role) => deptFor({ kind: 'worker', role })), ['lib', 'mkt', 'mkt', 'sup']);
  });

  test("each agent's status follows its tasks and goals", () => {
    const m = buildModel(
      state({
        goals: [GOAL, { ...GOAL, id: 'g2', text: 'Plan me', status: 'open' }],
        tasks: [
          task({}),
          task({ id: 't2', title: 'Send the launch email', ownerId: 'zara', state: 'awaiting_approval', finalAction: EMAIL }),
          task({ id: 't3', title: 'Later', ownerId: 'kai', state: 'assigned', steps: 0 }),
        ],
      }),
      [],
    );
    const by = Object.fromEntries(m.agents.map((a: any) => [a.id, a]));
    assert.deepEqual([by.ava.status, by.ava.statusLabel, by.ava.doing], ['thinking', 'Planning', 'Plan me']);
    assert.equal(by.ava.roleLabel, 'Chief of Staff');
    assert.deepEqual([by.kai.status, by.kai.task.id, by.kai.queue.map((t: any) => t.id)], ['working', 't1', ['t3']]);
    assert.deepEqual([by.zara.status, by.zara.statusLabel], ['blocked', 'Needs your approval']);
    assert.deepEqual([by.rex.status, by.rex.task], ['idle', null]);

    const reviewing = buildModel(state({ tasks: [task({ state: 'review' })] }), []);
    const rex = reviewing.agents.find((a: any) => a.id === 'rex');
    assert.deepEqual([rex.status, rex.statusLabel, rex.task.id], ['thinking', 'Reviewing', 't1']);
    assert.equal(reviewing.agents.find((a: any) => a.id === 'kai').status, 'waiting');
  });

  test('paused, benched and a paused company win over work', () => {
    const agents = AGENTS.map((a) => (a.id === 'kai' ? { ...a, paused: true } : a.id === 'zara' ? { ...a, benched: true } : a));
    const m = buildModel(state({ agents, tasks: [task({}), task({ id: 't2', ownerId: 'zara' })] }), []);
    const by = Object.fromEntries(m.agents.map((a: any) => [a.id, a]));
    assert.deepEqual([by.kai.status, by.zara.status, by.zara.statusLabel], ['paused', 'benched', 'Benched (too many failures)']);
    const stopped = buildModel(state({ companyPaused: true, tasks: [task({})] }), []);
    assert.ok(stopped.agents.every((a: any) => a.status === 'paused'));
    assert.equal(stopped.companyPaused, true);
  });

  test('the inbox has approvals with the exact action input, and escalations with their reason', () => {
    const m = buildModel(
      state({
        goals: [
          GOAL,
          { ...GOAL, id: 'g2', text: 'Too big', status: 'escalated', escalationReason: 'goal budget exhausted' },
          { ...GOAL, id: 'g3', text: 'Old', status: 'closed', escalationReason: 'every task was cancelled' },
        ],
        tasks: [
          task({ id: 't2', title: 'Send the launch email', ownerId: 'zara', state: 'awaiting_approval', finalAction: EMAIL }),
          task({ id: 't4', state: 'escalated', escalationReason: 'failed its checks or review 3 times' }),
        ],
      }),
      [],
    );
    assert.deepEqual(m.inbox.map((i: any) => [i.kind, i.id]), [['approval', 't2'], ['escalation', 't4'], ['goal', 'g2']]);
    assert.deepEqual(m.inbox[0].action, EMAIL);
    assert.equal(m.inbox[0].agentName, 'Zara');
    assert.equal(m.inbox[0].goalText, 'Brief, then email');
    assert.equal(m.inbox[1].reason, 'failed its checks or review 3 times');
    assert.deepEqual(m.inbox[1].reassignTo.map((a: any) => a.id), ['zara'], 'only other workers who are not benched');
    assert.equal(m.inbox[2].reason, 'goal budget exhausted');
    assert.equal(m.stats.needYou, 3, 'a goal the CEO closed no longer needs them');
    assert.equal(m.goals.find((g: any) => g.id === 'g3')!.statusLabel, 'Closed');
  });

  test('the inbox keeps its order as items arrive, so a new card never slides under the CEO\'s click', () => {
    // Review of M6: state.tasks is in plan order, so a task planned earlier would have jumped above one already on screen.
    const tasks = [
      task({ id: 'a', title: 'First in the plan', ownerId: 'zara', state: 'awaiting_approval', finalAction: EMAIL }),
      task({ id: 'b', title: 'Second in the plan', ownerId: 'zara', state: 'awaiting_approval', finalAction: EMAIL }),
      task({ id: 'c', state: 'escalated', escalationReason: 'stuck' }),
    ];
    const events = [
      { seq: 10, at: 0, type: 'approval.requested', agentId: 'zara', taskId: 'b', data: { action: EMAIL } },
      { seq: 11, at: 0, type: 'task.escalated', agentId: 'kai', taskId: 'c', data: { reason: 'stuck' } },
      { seq: 12, at: 0, type: 'approval.requested', agentId: 'zara', taskId: 'a', data: { action: EMAIL } },
    ];
    assert.deepEqual(buildModel(state({ tasks }), events).inbox.map((i: any) => i.id), ['b', 'c', 'a']);
    // Items whose request is older than the events the office holds come first: they are the oldest.
    assert.deepEqual(buildModel(state({ tasks }), events.slice(1)).inbox.map((i: any) => i.id), ['b', 'c', 'a']);
  });

  test('goals list their tasks with owner names and a progress estimate from the state', () => {
    const m = buildModel(state({ tasks: [task({ state: 'done' }), task({ id: 't2', ownerId: 'zara', state: 'assigned', after: ['t1'] })] }), []);
    assert.equal(m.goals[0].text, 'Brief, then email');
    assert.deepEqual(m.goals[0].tasks.map((t: any) => [t.ownerName, t.stateLabel, t.progress]), [['Kai', 'Done', 1], ['Zara', 'Queued', 0.05]]);
    assert.deepEqual([m.goals[0].spentTokens, m.goals[0].budgetTokens], [4_000, 100_000]);
  });

  test('each agent gets its own activity log from the events, newest last, as plain text', () => {
    const events = [
      { seq: 1, at: Date.UTC(2026, 10, 21, 9, 5), type: 'plan.accepted', agentId: 'ava', goalId: 'g1', data: { tasks: [task({}), task({ id: 't2', title: 'Send the launch email', ownerId: 'zara' })] } },
      { seq: 2, at: 0, type: 'task.started', agentId: 'kai', taskId: 't1' },
      { seq: 3, at: 0, type: 'task.step', agentId: 'kai', taskId: 't1', data: { tokens: 1_500, input: 1_200, output: 300 } },
      { seq: 4, at: 0, type: 'tool.executed', agentId: 'kai', taskId: 't1', data: { tool: 'files.write', detail: 'wrote brief.md' } },
      { seq: 5, at: 0, type: 'checks.failed', taskId: 't1', data: { results: [{ name: 'content.length', ok: false, detail: 'only 12 words' }] } },
      { seq: 6, at: 0, type: 'review.failed', agentId: 'rex', taskId: 't1', data: { feedback: 'Pricing is missing' } },
      { seq: 7, at: 0, type: 'agent.paused', agentId: 'kai' },
    ];
    const m = buildModel(state({ tasks: [task({})] }), events);
    const log = (id: string) => m.agents.find((a: any) => a.id === id).log.map((l: any) => [l.text, l.cls]);
    assert.deepEqual(log('ava'), [['Planned 2 tasks: Write brief.md → Kai; Send the launch email → Zara', 'ok']]);
    assert.deepEqual(log('kai'), [
      ['Started: Write brief.md', ''],
      ['Model turn · 1.5k tokens', 'th'],
      ['✓ files.write: wrote brief.md', ''],
      ['Checks failed: content.length: only 12 words', 'wa'],
      ['Review failed (Rex): Pricing is missing', 'wa'],
      ['Paused by you', 'wa'],
    ]);
    assert.deepEqual(log('rex'), [['Sent back: Write brief.md', 'wa']]);
    assert.match(m.agents.find((a: any) => a.id === 'ava').log[0].time, /^\d\d:\d\d$/, 'local clock time of the event');
    // Agent-written text stays text: the office escapes it when it renders.
    assert.equal(describeEvent({ seq: 9, at: 0, type: 'task.submitted', agentId: 'kai', taskId: 't1', data: { summary: '<img src=x onerror=alert(1)>' } }, { taskTitle: () => 'T', agentName: () => 'Kai' })[0].text, 'Submitted: T');
  });

  test('a log keeps only the newest lines per agent', () => {
    const events = Array.from({ length: 150 }, (_, i) => ({ seq: i + 1, at: 0, type: 'task.step', agentId: 'kai', taskId: 't1', data: { tokens: i } }));
    const kai = buildModel(state(), events).agents.find((a: any) => a.id === 'kai');
    assert.equal(kai.log.length, 80);
    assert.equal(kai.log.at(-1).text, 'Model turn · 149 tokens');
  });

  test('cost: local models are free, models without a price say so, estimates are marked', () => {
    assert.equal(formatCost({ tokens: 12_000, cost: 0, unpricedTokens: 0, estimated: false }), '$0.00');
    assert.equal(formatCost({ tokens: 12_000, cost: 1.234, unpricedTokens: 0, estimated: true }), '≈ $1.23');
    assert.equal(formatCost({ tokens: 12_000, cost: null, unpricedTokens: 12_000, estimated: false }), 'no price set');
    assert.equal(formatCost({ tokens: 12_000, cost: 0.5, unpricedTokens: 2_000, estimated: false }), '$0.50 + 2k tokens unpriced');
    assert.equal(formatCost(undefined), '$0.00');
    const m = buildModel(state({ usage: { agents: { kai: { tokens: 3_000, input: 2_000, output: 1_000, cost: 0, unpricedTokens: 0, estimated: false } }, total: { tokens: 3_000, cost: 0, unpricedTokens: 0, estimated: false } } }), []);
    assert.deepEqual([m.agents.find((a: any) => a.id === 'kai').usage.tokens, m.stats.cost, m.stats.tokens], [3_000, '$0.00', 3_000]);
  });

  test('live events that need the CEO, or finish something, become toasts', () => {
    const ctx = { taskTitle: () => 'Send the launch email', agentName: (id: string) => ({ zara: 'Zara', kai: 'Kai' })[id] ?? id };
    assert.deepEqual(toastFor({ seq: 1, at: 0, type: 'approval.requested', agentId: 'zara', taskId: 't2', data: { action: EMAIL } }, ctx), { text: 'Zara needs your approval: email.send', kind: 'blocked' });
    assert.deepEqual(toastFor({ seq: 2, at: 0, type: 'task.done', agentId: 'kai', taskId: 't1' }, ctx), { text: 'Kai finished “Send the launch email”', kind: 'ok' });
    assert.deepEqual(toastFor({ seq: 3, at: 0, type: 'goal.completed', goalId: 'g1' }, { ...ctx, goalText: () => 'Brief, then email' }), { text: 'Goal done: Brief, then email', kind: 'goal' });
    assert.deepEqual(toastFor({ seq: 4, at: 0, type: 'goal.closed', goalId: 'g1' }, { ...ctx, goalText: () => 'Brief, then email' }), { text: 'Goal closed: Brief, then email', kind: 'goal' });
    assert.deepEqual(toastFor({ seq: 4, at: 0, type: 'task.escalated', taskId: 't2', data: { reason: 'stuck' } }, ctx), { text: '“Send the launch email” needs you: stuck', kind: 'blocked' });
    assert.equal(toastFor({ seq: 5, at: 0, type: 'task.step', agentId: 'kai', taskId: 't1', data: { tokens: 1 } }, ctx), null);
  });
});
