// The office's view model (M6). Pure: it turns the server's /state and the
// recent events from /stream into what the office shows. It never decides
// anything; every action the CEO takes goes back to the server's API.
// Text from agents (titles, summaries, feedback) is returned as plain text:
// the page escapes it when it renders.

/** Lines kept per agent's activity log. */
export const LOG_LINES = 80;

const STATUS_LABEL = {
  working: 'Working',
  thinking: 'Thinking',
  waiting: 'Waiting for review',
  blocked: 'Needs you',
  idle: 'Idle',
  paused: 'Paused',
  benched: 'Benched (too many failures)',
};

const TASK_STATE_LABEL = {
  planned: 'Planned',
  assigned: 'Queued',
  working: 'In progress',
  review: 'In review',
  awaiting_approval: 'Waiting on you',
  done: 'Done',
  escalated: 'Needs you',
  cancelled: 'Cancelled',
};

const GOAL_STATUS_LABEL = { open: 'Planning', planned: 'In progress', done: 'Done', escalated: 'Needs you', closed: 'Closed' };

/** Where an agent sits: the CEO's roles are free text, so this guesses from the words in it. */
export function deptFor(agent) {
  if (agent.kind === 'orchestrator') return 'exec';
  const role = String(agent.role ?? '').toLowerCase();
  if (/engineer|developer|devops|\bqa\b|programmer/.test(role)) return 'eng';
  if (/writer|content|market|growth|design|brand|social|copy/.test(role)) return 'mkt';
  if (/sales|account|business|\bsdr\b|deal/.test(role)) return 'sales';
  if (/support|success|help/.test(role)) return 'sup';
  return 'lib';
}

const SMALL_WORDS = new Set(['of', 'and', 'the', 'for', 'to', 'a', 'an', 'in', 'on']);
/** "chief-of-staff" → "Chief of Staff". */
const roleLabel = (role) =>
  String(role ?? '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w.toLowerCase()) ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1)))
    .join(' ');

/** A rough bar for a task, from its state only (the engine does not know "percent done"). */
function progress(t) {
  switch (t.state) {
    case 'done':
      return 1;
    case 'awaiting_approval':
      return 0.9;
    case 'review':
      return 0.8;
    case 'working':
      return Math.min(0.75, 0.15 + 0.08 * (t.steps ?? 0));
    case 'cancelled':
      return 0;
    default:
      return 0.05;
  }
}

const OPEN_TASK = new Set(['planned', 'assigned', 'working', 'review', 'awaiting_approval', 'escalated']);

function agentStatus(agent, companyPaused, tasks, goals) {
  if (agent.benched) return { status: 'benched' };
  if (agent.paused || companyPaused) return { status: 'paused', label: companyPaused && !agent.paused ? 'Company paused' : 'Paused' };
  if (agent.kind === 'orchestrator') {
    const open = goals.find((g) => g.status === 'open');
    return open ? { status: 'thinking', label: 'Planning', doing: open.text } : { status: 'idle' };
  }
  if (agent.kind === 'reviewer') {
    const t = tasks.find((x) => x.state === 'review' && x.ownerId !== agent.id);
    return t ? { status: 'thinking', label: 'Reviewing', task: t, doing: t.title } : { status: 'idle' };
  }
  const mine = tasks.filter((t) => t.ownerId === agent.id && OPEN_TASK.has(t.state));
  const first = (state) => mine.find((t) => t.state === state);
  const approval = first('awaiting_approval');
  const escalated = first('escalated');
  if (approval) return { status: 'blocked', label: 'Needs your approval', task: approval };
  if (escalated) return { status: 'blocked', label: 'Escalated to you', task: escalated };
  const working = first('working');
  if (working) return { status: 'working', task: working };
  const review = first('review');
  if (review) return { status: 'waiting', task: review };
  return { status: 'idle' };
}

/**
 * @param {any} state the JSON from GET /state
 * @param {any[]} events recent events (any order is accepted; they are sorted by seq)
 */
export function buildModel(state, events) {
  const agents = state.agents ?? [];
  const tasks = state.tasks ?? [];
  const goals = state.goals ?? [];
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  // Titles of tasks that only appear in events (an older plan, for example).
  const titles = new Map();
  const goalById = new Map(goals.map((g) => [g.id, g]));
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (const e of sorted) if (e.type === 'plan.accepted') for (const t of e.data?.tasks ?? []) titles.set(t.id, t.title);
  const ctx = {
    agentName: (id) => names.get(id) ?? id ?? 'someone',
    taskTitle: (id) => taskById.get(id)?.title ?? titles.get(id) ?? 'a task',
    taskOwner: (id) => taskById.get(id)?.ownerId,
    goalText: (id) => goalById.get(id)?.text ?? 'a goal',
  };

  const logs = new Map(agents.map((a) => [a.id, []]));
  for (const e of sorted) {
    for (const line of describeEvent(e, ctx)) {
      const list = logs.get(line.agentId);
      if (!list) continue;
      list.push({ seq: e.seq, time: clock(e.at), text: line.text, cls: line.cls });
      if (list.length > LOG_LINES) list.shift();
    }
  }

  const modelAgents = agents.map((a) => {
    const s = agentStatus(a, state.companyPaused, tasks, goals);
    const queue = a.kind === 'worker' ? tasks.filter((t) => t.ownerId === a.id && t.state === 'assigned' && t !== s.task) : [];
    return {
      id: a.id,
      name: a.name,
      kind: a.kind,
      role: a.role,
      roleLabel: roleLabel(a.role),
      model: a.model,
      tools: a.tools ?? [],
      dept: deptFor(a),
      paused: !!a.paused,
      benched: !!a.benched,
      status: s.status,
      statusLabel: s.label ?? STATUS_LABEL[s.status],
      task: s.task ?? null,
      doing: s.doing ?? s.task?.title ?? null,
      queue,
      usage: state.usage?.agents?.[a.id] ?? null,
      log: logs.get(a.id),
    };
  });

  const inbox = [];
  for (const t of tasks) {
    if (t.state !== 'awaiting_approval') continue;
    inbox.push({ kind: 'approval', id: t.id, title: t.title, agentId: t.ownerId, agentName: ctx.agentName(t.ownerId), action: t.finalAction, goalText: ctx.goalText(t.goalId) });
  }
  for (const t of tasks) {
    if (t.state !== 'escalated') continue;
    const reassignTo = agents.filter((a) => a.kind === 'worker' && a.id !== t.ownerId && !a.benched).map((a) => ({ id: a.id, name: a.name }));
    inbox.push({ kind: 'escalation', id: t.id, title: t.title, agentId: t.ownerId, agentName: ctx.agentName(t.ownerId), reason: t.escalationReason ?? '', goalText: ctx.goalText(t.goalId), reassignTo });
  }
  for (const g of goals) if (g.status === 'escalated') inbox.push({ kind: 'goal', id: g.id, title: g.text, reason: g.escalationReason ?? '' });
  // In the order the requests arrived, so a new item is always added at the end and never moves
  // a card the CEO is about to click. Requests older than the events held here are the oldest.
  const arrived = new Map();
  for (const e of sorted) {
    if (e.type === 'approval.requested' || e.type === 'task.escalated') arrived.set(e.taskId, e.seq);
    if (e.type === 'goal.escalated') arrived.set(e.goalId, e.seq);
  }
  const order = new Map(inbox.map((item, i) => [item, i]));
  inbox.sort((x, y) => (arrived.get(x.id) ?? 0) - (arrived.get(y.id) ?? 0) || order.get(x) - order.get(y));

  const modelGoals = [...goals].reverse().map((g) => ({
    id: g.id,
    text: g.text,
    status: g.status,
    statusLabel: GOAL_STATUS_LABEL[g.status] ?? g.status,
    spentTokens: g.spentTokens,
    budgetTokens: g.budgetTokens,
    tasks: tasks
      .filter((t) => t.goalId === g.id)
      .map((t) => ({ id: t.id, title: t.title, ownerId: t.ownerId, ownerName: ctx.agentName(t.ownerId), state: t.state, stateLabel: TASK_STATE_LABEL[t.state] ?? t.state, progress: progress(t) })),
  }));

  return {
    seq: state.seq,
    companyPaused: !!state.companyPaused,
    agents: modelAgents,
    goals: modelGoals,
    inbox,
    stats: {
      employees: agents.length,
      working: modelAgents.filter((a) => a.status === 'working' || a.status === 'thinking').length,
      needYou: inbox.length,
      cost: formatCost(state.usage?.total),
      tokens: state.usage?.total?.tokens ?? 0,
    },
  };
}

const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));
const clip = (s, n = 140) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};
function clock(at) {
  if (!Number.isFinite(at) || at <= 0) return '';
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The activity-log lines an event adds, each for one agent.
 * @returns {{agentId: string, text: string, cls: string}[]}
 */
export function describeEvent(e, ctx) {
  const d = e.data ?? {};
  const owner = ctx.taskOwner?.(e.taskId) ?? e.agentId;
  const title = e.taskId ? ctx.taskTitle(e.taskId) : '';
  const line = (agentId, text, cls = '') => (agentId ? [{ agentId, text, cls }] : []);
  switch (e.type) {
    case 'plan.accepted': {
      const list = (d.tasks ?? []).map((t) => `${t.title} → ${ctx.agentName(t.ownerId)}`).join('; ');
      return line(e.agentId, `Planned ${(d.tasks ?? []).length} tasks: ${list}`, 'ok');
    }
    case 'plan.rejected':
      return line(e.agentId, `Plan refused: ${clip(d.errors?.[0])}`, 'wa');
    case 'goal.step':
      return line(e.agentId, `Model turn · ${kTokens(d.tokens ?? 0)} tokens`, 'th');
    case 'task.assigned':
      return line(e.agentId ?? d.ownerId, `Assigned: ${title}`);
    case 'task.started':
      return line(e.agentId, `Started: ${title}`);
    case 'task.step':
    case 'task.usage':
      return line(e.agentId, `Model turn · ${kTokens(d.tokens ?? 0)} tokens`, 'th');
    case 'tool.executed':
      return line(e.agentId, `✓ ${d.tool}: ${clip(d.detail, 100)}`);
    case 'tool.failed':
      return line(e.agentId, `✗ ${d.tool}: ${clip(d.detail, 100)}`, 'wa');
    case 'tool.denied':
      return line(e.agentId, `Not allowed: ${d.tool}${d.reason ? ` (${clip(d.reason, 80)})` : ''}`, 'wa');
    case 'task.submitted':
      return line(e.agentId, `Submitted: ${title}`);
    case 'task.contract_failed':
      return line(e.agentId ?? owner, `Submission refused: ${clip(d.reason)}`, 'wa');
    case 'task.self_check_failed':
      return line(e.agentId ?? owner, `Self-check incomplete: ${clip((d.missing ?? []).join('; '))}`, 'wa');
    case 'checks.passed':
      return line(owner, 'Automated checks passed', 'ok');
    case 'checks.failed': {
      const bad = (d.results ?? []).find((r) => !r.ok);
      return line(owner, `Checks failed: ${bad ? `${bad.name}: ${clip(bad.detail, 100)}` : ''}`, 'wa');
    }
    case 'review.passed':
      return [...line(e.agentId, `Passed: ${title}`, 'ok'), ...(owner !== e.agentId ? line(owner, `Review passed (${ctx.agentName(e.agentId)})`, 'ok') : [])];
    case 'review.failed':
      return [...line(e.agentId, `Sent back: ${title}`, 'wa'), ...(owner !== e.agentId ? line(owner, `Review failed (${ctx.agentName(e.agentId)}): ${clip(d.feedback)}`, 'wa') : [])];
    case 'approval.requested':
      return line(e.agentId ?? owner, `Waiting for your approval → ${d.action?.tool ?? 'action'}`, 'wa');
    case 'approval.granted':
      return line(e.agentId ?? owner, 'Approved by you', 'ok');
    case 'approval.rejected':
      return line(e.agentId ?? owner, `Rejected by you${d.note ? `: ${clip(d.note)}` : ''}`, 'wa');
    case 'action.started':
      return line(e.agentId ?? owner, `Running ${d.tool}…`);
    case 'action.executed':
      return line(e.agentId ?? owner, `✓ ${d.tool}: ${clip(d.detail, 100)}`, 'ok');
    case 'action.failed':
      return line(e.agentId ?? owner, `✗ ${d.tool} failed: ${clip(d.detail, 100)}`, 'wa');
    case 'task.done':
      return line(e.agentId ?? owner, `✓ Done: ${title}`, 'ok');
    case 'task.escalated':
      return line(owner, `Escalated to you: ${clip(d.reason)}`, 'wa');
    case 'task.cancelled':
      return line(owner, `Cancelled: ${title}`, 'wa');
    case 'agent.paused':
      return line(e.agentId, 'Paused by you', 'wa');
    case 'agent.resumed':
      return line(e.agentId, 'Back at work', 'ok');
    case 'agent.benched':
      return line(e.agentId, `Benched: ${clip(d.reason ?? 'too many failures')}`, 'wa');
    case 'agent.unbenched':
      return line(e.agentId, 'Unbenched by you', 'ok');
    default:
      return [];
  }
}

/** A short notice for a live event the CEO should see, or null. */
export function toastFor(e, ctx) {
  const d = e.data ?? {};
  switch (e.type) {
    case 'approval.requested':
      return { text: `${ctx.agentName(e.agentId)} needs your approval: ${d.action?.tool ?? 'an action'}`, kind: 'blocked' };
    case 'task.escalated':
      return { text: `“${ctx.taskTitle(e.taskId)}” needs you: ${clip(d.reason, 90)}`, kind: 'blocked' };
    case 'goal.escalated':
      return { text: `Goal needs you: ${clip(d.reason, 90)}`, kind: 'blocked' };
    case 'task.done':
      return { text: `${ctx.agentName(e.agentId)} finished “${ctx.taskTitle(e.taskId)}”`, kind: 'ok' };
    case 'goal.completed':
      return { text: `Goal done: ${ctx.goalText ? ctx.goalText(e.goalId) : ''}`, kind: 'goal' };
    case 'goal.closed':
      return { text: `Goal closed: ${ctx.goalText ? ctx.goalText(e.goalId) : ''}`, kind: 'goal' };
    case 'action.failed':
      return { text: `${d.tool ?? 'An action'} failed: ${clip(d.detail, 90)}`, kind: 'blocked' };
    default:
      return null;
  }
}

/** Cost as the CEO reads it. Unpriced models are said to be unpriced, never shown as free. */
export function formatCost(usage) {
  if (!usage) return '$0.00';
  const unpriced = usage.unpricedTokens > 0 ? `${kTokens(usage.unpricedTokens)} tokens unpriced` : '';
  if (usage.cost === null || usage.cost === undefined) return unpriced ? 'no price set' : '$0.00';
  const money = `${usage.estimated ? '≈ ' : ''}$${usage.cost.toFixed(2)}`;
  return unpriced ? `${money} + ${unpriced}` : money;
}
