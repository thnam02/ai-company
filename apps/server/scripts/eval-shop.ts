/**
 * The shop-team eval (S1, ADR 0006): Vietnamese golden goals run against a
 * real model on the sample shop data, through the real boot path (shop.db,
 * shop tools, gate-3 shop checks, the reviewer). Nothing is approved: a goal
 * passes when its proposal waits for the CEO with its checks and review
 * passed, or, for a report, when the report is done. Each goal runs in a
 * fresh company, so one that times out cannot disturb the next.
 *
 *   OLLAMA_URL=http://127.0.0.1:11434 node apps/server/scripts/eval-shop.ts [runs]
 *
 * LIVE_MODEL (default qwen3:8b), EVAL_RUN_MINUTES per goal (default 20),
 * EVAL_ONLY=<id,id> to run some goals, EVAL_REPORT (default
 * docs/runs/<date>-eval-shop-<model>.md), EVAL_LOGS (default
 * data/eval/shop-<stamp>): each goal's event log, workspace and events.json.
 *
 * EVAL_RELAY=<agent id,...> (an experiment, never for production): those
 * agents' model turns are relayed through files instead of a model. Each
 * request is written to data/eval/relay/<n>-<agent>.request.md, and the run
 * waits for <n>-<agent>.response.txt (the answer text; a structured-output
 * turn answers with the JSON alone). A person or another assistant answers.
 * The answers still go through the engine like any model's.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { OllamaProvider, type AgentModel, type AgentView, type ChatRequest, type ChatResult, type ModelProvider } from '@ai-company/agents';
import { boot, configFromEnv } from '../src/boot.ts';
import { IMPORT_KINDS, parseImport } from '../src/shop/import.ts';
import { ShopStore } from '../src/shop/store.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SAMPLE = join(ROOT, 'apps/server/config/shop-sample');
const SHOP_TEAM = join(ROOT, 'apps/server/config/shop-team.json');
const MODEL = process.env.LIVE_MODEL || 'qwen3:8b';
const RUNS = Number(process.argv[2] ?? process.env.EVAL_RUNS ?? 1);
const GOAL_MS = Number(process.env.EVAL_RUN_MINUTES ?? 20) * 60_000;
const TOKEN = 'eval-shop-token-0123456789';
const RELAY = (process.env.EVAL_RELAY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const RELAY_DIR = join(ROOT, 'data', 'eval', 'relay');
let relayCount = 0;

/** A model turn answered through files (EVAL_RELAY). */
class RelayProvider implements ModelProvider {
  readonly id = 'relay';
  private readonly agentId: string;
  constructor(agentId: string) {
    this.agentId = agentId;
  }
  async chat(request: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
    mkdirSync(RELAY_DIR, { recursive: true });
    const base = join(RELAY_DIR, `${String(++relayCount).padStart(3, '0')}-${this.agentId}`);
    const prompt = [
      ...request.messages.map((m) => `## ${m.role}${m.role === 'tool' ? ` (${m.name})` : ''}\n\n${m.content}${m.role === 'assistant' && m.toolCalls?.length ? `\n\ntool calls: ${JSON.stringify(m.toolCalls)}` : ''}`),
      ...(request.tools?.length ? [`## tools\n\n${JSON.stringify(request.tools, null, 1)}`] : []),
      ...(request.format ? [`## answer format (JSON schema; answer with the JSON only)\n\n${JSON.stringify(request.format, null, 1)}`] : []),
    ].join('\n\n');
    writeFileSync(`${base}.request.md`, prompt);
    console.error(`[eval-shop] relay: waiting for ${base}.response.txt`);
    while (!existsSync(`${base}.response.txt`)) {
      if (signal?.aborted) throw new Error('relay aborted');
      await new Promise((r) => setTimeout(r, 2_000));
    }
    await new Promise((r) => setTimeout(r, 300)); // let the writer finish
    const text = readFileSync(`${base}.response.txt`, 'utf8').trim();
    const chars = prompt.length;
    return { text, toolCalls: [], usage: { inputTokens: Math.round(chars / 3.5), outputTokens: Math.round(text.length / 3.5), estimated: true } };
  }
}

const LOG_DIR = process.env.EVAL_LOGS || join(ROOT, 'data', 'eval', `shop-${new Date().toISOString().replace(/[:.]/g, '-')}`);

interface Golden {
  id: string;
  goal: string;
  /** Pass: a task waits for approval with one of these tools. Empty: pass when every task is done and a report file exists. */
  tools: string[];
  budgetTokens: number;
}

export const GOLDEN: Golden[] = [
  {
    id: 'chat-tuong-thich',
    goal: 'Soạn trả lời cho cuộc chat C-DEMO-2: khách hỏi pin DEMO-PIN20 có lắp được máy Makita không.',
    tools: ['shop.draft_reply'],
    budgetTokens: 60_000,
  },
  {
    id: 'danh-gia-2-sao',
    goal: 'Soạn trả lời công khai cho đánh giá 2 sao R-DEMO-1 của DEMO-KD20.',
    tools: ['shop.propose_review_reply'],
    budgetTokens: 60_000,
  },
  {
    id: 'tieu-de',
    goal: 'CTR của DEMO-KD20 trên Shopee ngày 2026-11-23 giảm gần một nửa so với 7 ngày trước. Đề xuất tiêu đề mới cho DEMO-KD20 trên Shopee.',
    tools: ['shop.propose_listing'],
    budgetTokens: 80_000,
  },
  {
    id: 'doi-thu-ha-gia',
    goal: 'Shop Đối Thủ A hạ giá DEMO-KD20 từ 1.550.000đ xuống 1.350.000đ. Phân tích và đề xuất giá mới cho DEMO-KD20 trên Shopee, không dưới giá sàn.',
    tools: ['shop.propose_price', 'shop.propose_listing'],
    budgetTokens: 100_000,
  },
  {
    id: 'bao-cao-sang',
    goal: 'Báo cáo sáng cho CEO: số liệu ngày 2026-11-23 so với hôm trước và trung bình 7 ngày, top 3 mã lãi và lỗ, tồn kho sắp hết, 3 việc nên làm hôm nay.',
    tools: [],
    budgetTokens: 80_000,
  },
];

interface Outcome {
  run: number;
  id: string;
  passed: boolean;
  why: string;
  minutes: number;
  tokens: number;
  checksFailed: number;
  reviewAttempts: number;
  proposal: string;
}

/** Check runs that failed, read from the event log after the server stopped. */
function checksFailed(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare(`SELECT count(*) AS n FROM events WHERE type = 'checks.failed'`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

function events(dbPath: string): unknown[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare('SELECT seq, type, task_id, agent_id, data FROM events ORDER BY seq').all() as { data: string | null }[]).map((e) => ({ ...e, data: e.data ? JSON.parse(e.data) : null }));
  } finally {
    db.close();
  }
}

async function oneGoal(run: number, g: Golden): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), 'eval-shop-'));
  const dataDir = join(dir, 'data');
  // The sample data, and the team without its clock: only the golden goals run.
  const store = ShopStore.open(join(dataDir, 'shop.db'));
  for (const kind of IMPORT_KINDS) {
    const parsed = parseImport(kind, readFileSync(join(SAMPLE, `${kind}.csv`), 'utf8'));
    if (!parsed.ok) throw new Error(`sample ${kind}: ${parsed.problems.join('; ')}`);
    store.apply(kind, parsed.rows as never);
  }
  store.close();
  const team = JSON.parse(readFileSync(SHOP_TEAM, 'utf8'));
  team.shop.schedules = [];
  team.shop.monitors = false;
  for (const a of team.agents) a.model = `ollama:${MODEL}`;
  writeFileSync(join(dir, 'shop-team.json'), JSON.stringify(team));

  // Always local, whatever HOST the shell has.
  const config = configFromEnv({ ...process.env, CEO_TOKEN: TOKEN, AGENTS: 'on', DATA_DIR: dataDir, WORKSPACE_DIR: join(dir, 'workspace'), COMPANY_CONFIG: join(dir, 'shop-team.json'), HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '' });
  let running: Awaited<ReturnType<typeof boot>>;
  try {
    const ollama = new OllamaProvider({ baseUrl: config.agents.ollamaUrl });
    const options = Object.fromEntries((team.agents as { id: string; options?: Record<string, unknown> }[]).map((a) => [a.id, a.options ?? {}]));
    const modelFor = (agent: AgentView): AgentModel => (RELAY.includes(agent.id) ? { provider: new RelayProvider(agent.id), model: 'relay' } : { provider: ollama, model: MODEL, options: options[agent.id] });
    running = await boot(config, { onFatal: (e) => console.error(`FATAL ${e.message}`), ...(RELAY.length ? { modelFor } : {}) });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${running.url}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return res.json() as Promise<any>;
  };
  let out: Outcome;
  try {
    const started = Date.now();
    const goal = await api('POST', '/goals', { text: g.goal, budgetTokens: g.budgetTokens });
    let state: any;
    let tasks: any[] = [];
    let settled = false;
    while (Date.now() - started < GOAL_MS) {
      await new Promise((r) => setTimeout(r, 3_000));
      state = await api('GET', '/state');
      const gs = state.goals.find((x: any) => x.id === goal.id);
      tasks = state.tasks.filter((t: any) => t.goalId === goal.id);
      if (gs.status === 'escalated' || gs.status === 'done') settled = true;
      if (tasks.some((t: any) => t.state === 'escalated' || t.state === 'cancelled')) settled = true;
      if (tasks.length && tasks.every((t: any) => t.state === 'done' || t.state === 'awaiting_approval')) settled = true;
      if (settled) break;
    }
    const waiting = tasks.filter((t: any) => t.state === 'awaiting_approval' && t.finalAction && g.tools.includes(t.finalAction.tool));
    let passed: boolean;
    let why: string;
    if (!settled) [passed, why] = [false, 'timed out'];
    else if (g.tools.length) {
      passed = waiting.length > 0;
      const stuck = tasks.find((t: any) => t.state === 'escalated');
      why = passed ? `${waiting[0].finalAction.tool} waits for the CEO` : stuck ? `escalated: ${stuck.escalationReason}` : `no ${g.tools.join(' or ')} waiting (${tasks.map((t: any) => `${t.ownerId}:${t.state}`).join(', ') || 'no plan'})`;
    } else {
      const files = tasks.flatMap((t: any) => t.artifacts as string[]).filter((f) => /^reports\/.+\.md$/.test(f));
      passed = tasks.length > 0 && tasks.every((t: any) => t.state === 'done') && files.length > 0;
      why = passed ? `report ${files[0]}` : `tasks ${tasks.map((t: any) => `${t.ownerId}:${t.state}`).join(', ') || 'none'}`;
    }
    const shown = waiting[0]?.finalAction ? JSON.stringify(waiting[0].finalAction.input) : '';
    out = {
      run,
      id: g.id,
      passed,
      why,
      minutes: Math.round((Date.now() - started) / 6_000) / 10,
      tokens: tasks.reduce((n: number, t: any) => n + t.tokens, 0),
      checksFailed: 0,
      reviewAttempts: tasks.reduce((n: number, t: any) => n + t.reviewAttempts, 0),
      proposal: shown.length > 600 ? `${shown.slice(0, 600)}…` : shown,
    };
    console.error(`[eval-shop] run ${run} ${g.id}: ${passed ? 'PASS' : 'FAIL'} (${why})`);
  } finally {
    await running.stop();
  }
  out.checksFailed = checksFailed(join(dataDir, 'company.db'));
  // Keep what happened, for diagnosis: the events as JSON and the workspace.
  const kept = join(LOG_DIR, `run${run}-${g.id}`);
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, 'events.json'), JSON.stringify(events(join(dataDir, 'company.db')), null, 1));
  cpSync(join(dir, 'workspace'), join(kept, 'workspace'), { recursive: true });
  // The agents' conversations (their checkpoints), to see what a model actually answered.
  if (existsSync(join(dataDir, 'agents.db'))) cpSync(join(dataDir, 'agents.db'), join(kept, 'agents.db'));
  rmSync(dir, { recursive: true, force: true });
  return out;
}

function report(outcomes: Outcome[], goals: Golden[]): string {
  const date = new Date().toISOString().slice(0, 10);
  const pass = outcomes.filter((o) => o.passed).length;
  const lines = [
    `# Shop-team eval, ${date}: ${MODEL}${RELAY.length ? `, with ${RELAY.join(', ')} relayed (answered through files, not by ${MODEL})` : ''}`,
    '',
    `${pass} of ${outcomes.length} golden goals passed (${RUNS} run(s) of ${goals.length} goals) on the sample shop data. A proposal passes when it waits for the CEO with its checks and review passed; nothing was approved. Generated by \`apps/server/scripts/eval-shop.ts\`.`,
    '',
    '| Run | Goal | Result | Why | Minutes | Tokens | Checks failed | Reviews |',
    '|---|---|---|---|---|---|---|---|',
    ...outcomes.map((o) => `| ${o.run} | ${o.id} | ${o.passed ? 'pass' : 'FAIL'} | ${o.why.replace(/\|/g, '/').replace(/\n/g, ' ')} | ${o.minutes} | ${o.tokens} | ${o.checksFailed} | ${o.reviewAttempts} |`),
    '',
    '## Proposals waiting for the CEO',
    '',
    ...outcomes.filter((o) => o.proposal).map((o) => `- **${o.id}** (run ${o.run}): \`${o.proposal.replace(/`/g, "'")}\``),
    '',
  ];
  return lines.join('\n');
}

async function main() {
  if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error('runs must be a positive integer');
  const only = process.env.EVAL_ONLY?.split(',').map((s) => s.trim());
  const goals = only ? GOLDEN.filter((g) => only.includes(g.id)) : GOLDEN;
  const outcomes: Outcome[] = [];
  for (let run = 1; run <= RUNS; run++) for (const g of goals) outcomes.push(await oneGoal(run, g));
  const path = process.env.EVAL_REPORT || join(ROOT, 'docs', 'runs', `${new Date().toISOString().slice(0, 10)}-eval-shop-${MODEL.replace(/[^a-z0-9]+/gi, '-')}.md`);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, report(outcomes, goals));
  console.error(`[eval-shop] ${outcomes.filter((o) => o.passed).length}/${outcomes.length} passed; report: ${path}; logs: ${LOG_DIR}`);
}

await main();
