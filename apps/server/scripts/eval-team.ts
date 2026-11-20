/**
 * The test-team eval: runs the M3b scenario N times against a real model and
 * writes a report (pass/fail per run, failure category, tokens, time, peak
 * prompt size). Each run is a fresh company and workspace.
 *
 *   OLLAMA_URL=http://127.0.0.1:11434 node apps/server/scripts/eval-team.ts [runs]
 *
 * EVAL_RUNS (default 10), LIVE_MODEL (default qwen3:8b), EVAL_REPORT (default
 * docs/runs/<date>-eval-<model>.md), EVAL_LOGS (default data/eval/<stamp>):
 * per-run agent logs, model calls and event logs.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelCallInfo } from '@ai-company/agents';
import { liveTeam } from '../test/live-team.ts';
import { classifyRun, formatEvalReport, runStats, type EvalRun, type RunFacts } from '../src/eval.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const MODEL = process.env.LIVE_MODEL || 'qwen3:8b';
const RUNS = Number(process.argv[2] ?? process.env.EVAL_RUNS ?? 10);
const RUN_MS = Number(process.env.EVAL_RUN_MINUTES ?? 45) * 60_000;
const GOAL = 'Write a one-page product brief for our 3D AI office from the notes in workspace/notes/ and save it as brief.md, then draft a launch email to our team (team@example.com).';

const date = new Date().toISOString().slice(0, 10);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const slug = MODEL.replace(/[^a-z0-9]+/gi, '-');
const reportPath = process.env.EVAL_REPORT || join(ROOT, 'docs', 'runs', `${date}-eval-${slug}.md`);
const logDir = process.env.EVAL_LOGS || join(ROOT, 'data', 'eval', stamp);

if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error(`runs must be a positive integer, got ${process.argv[2] ?? process.env.EVAL_RUNS}`);
mkdirSync(logDir, { recursive: true });

async function oneRun(run: number): Promise<EvalRun> {
  const calls: ModelCallInfo[] = [];
  const started = Date.now();
  const t = await liveTeam({ ollamaUrl: OLLAMA_URL, model: MODEL, onModelCall: (c) => calls.push(c) });
  const facts: RunFacts = { briefChars: 0, outboxFiles: 0, timedOut: false };
  let goalId = '';
  try {
    const created = await t.call('POST', '/goals', { text: GOAL, budgetTokens: 400_000 });
    if (created.status !== 201 && created.status !== 200) throw new Error(`POST /goals: ${created.status} ${JSON.stringify(created.body)}`);
    goalId = created.body.id;
    t.runtime.start();
    const tasks = () => t.engine.listTasks();
    const settled = () => {
      const g = t.engine.getGoal(goalId)!;
      return (
        g.status === 'escalated' ||
        g.status === 'done' ||
        tasks().some((x) => x.state === 'escalated' || x.state === 'cancelled') ||
        (tasks().length > 0 && tasks().every((x) => x.state === 'done' || x.state === 'awaiting_approval'))
      );
    };
    try {
      await t.until(settled, RUN_MS, 'the team to finish or escalate');
    } catch {
      facts.timedOut = true;
    }
    await t.runtime.stop();
    // The CEO approves what reached them; the email goes out through the gateway.
    for (const x of tasks().filter((x) => x.state === 'awaiting_approval' && x.finalAction?.tool === 'email.send')) {
      await t.call('POST', `/tasks/${x.id}/approval`, { approved: true });
      await t.until(() => t.engine.getTask(x.id)!.actionResult !== null, 60_000, 'the email to be written').catch(() => undefined);
    }
    const brief = join(t.workspace, 'brief.md');
    facts.briefChars = existsSync(brief) ? readFileSync(brief, 'utf8').length : 0;
    const outbox = join(t.workspace, 'outbox');
    facts.outboxFiles = existsSync(outbox) ? readdirSync(outbox).length : 0;
  } catch (e) {
    facts.error = (e as Error).message;
  }
  const events = t.store.all();
  const goal = goalId ? t.engine.getGoal(goalId) : undefined;
  const verdict = goal ? classifyRun({ goal, tasks: t.engine.listTasks(), events, calls, facts }) : { passed: false, category: 'other' as const, detail: `harness error: ${facts.error ?? 'no goal'}` };
  const result: EvalRun = { run, seconds: (Date.now() - started) / 1000, ...verdict, ...runStats({ events, calls }) };

  writeFileSync(join(logDir, `run-${run}.log`), t.logs.join('\n') + '\n');
  writeFileSync(join(logDir, `run-${run}.json`), JSON.stringify({ result, facts, calls, events }, null, 1));
  t.report(`eval run ${run}`);
  await t.stop();
  return result;
}

const runs: EvalRun[] = [];
const write = () => writeFileSync(reportPath, formatEvalReport(runs, { model: MODEL, date, logDir: logDir.startsWith(ROOT) ? logDir.slice(ROOT.length) : logDir }));
for (let i = 1; i <= RUNS; i++) {
  console.error(`[eval] run ${i}/${RUNS} on ${MODEL}`);
  const r = await oneRun(i);
  runs.push(r);
  console.error(`[eval] run ${i}: ${r.passed ? 'pass' : `FAIL (${r.category}) ${r.detail}`} — ${(r.seconds / 60).toFixed(1)} min, ${r.tokens} tokens, peak prompt ${r.peakPromptTokens}`);
  write();
}
console.log(readFileSync(reportPath, 'utf8'));
console.error(`[eval] report: ${reportPath}`);
