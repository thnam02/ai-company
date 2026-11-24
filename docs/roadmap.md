# Roadmap

**Direction (decided 2026-11-18): a local-first desktop app.** Everything runs on the user's own computer: the server on `127.0.0.1`, a SQLite event store (Postgres stays available for a hosted version later), local models through Ollama with an optional Claude API key, and the 3D office in the browser, later wrapped in Electron. No cloud service may be required for the app to work. Reference machine: a 16 GB Apple-silicon Mac running `qwen3:8b`.

Build the parts that make real tools safe first. Each milestone is usable before the next starts. Work on one milestone at a time; a milestone is done only when every acceptance criterion holds and `npm test` and `npm run typecheck` pass.

Status: `[x]` done · `[ ]` not started

## [x] M1 · Core control plane (`packages/core`)

- [x] Task state machine with the legal-transition table
- [x] Policy engine: risk tiers, per-agent allowlists, tier-2 auto-approve list
- [x] Plan validation (gate 1)
- [x] Workflow engine: event-sourced commands for plans, start, steps, tool calls, submit, review, approval, escalation
- [x] Limits: steps, tokens, time, review attempts, loop detection, stuck detection, goal budget, circuit breaker, kill switch
- [x] In-memory event store with subscribe
- [x] 35 tests

## [x] M2 · Server and persistence (`apps/server`)

- [x] Postgres `EventStore` implementation (append-only `events` table, `seq` as identity); engine rebuilds on boot
- [x] HTTP API for CEO actions: create goal, approve/reject, pause/resume agent, kill switch, resolve escalation
- [x] WebSocket stream of events (with resume from `seq`) for the 3D office
- [x] Timer that calls `checkStuck()` every 30 s
- [x] Integration test: kill the server mid-task, restart, state is identical
- [x] `updateAgent` command (`agent.updated` event) so CEO config changes apply on boot: revoked tools are revoked, agents removed from the config lose all tools and are paused
- [x] 47 new tests (82 in total); Postgres tests run when `DATABASE_URL` is set (always in CI). See ADR 0002 for the durability design.

## [x] M2b · SQLite event store (local-first)

- [x] `SqliteEventStore` implementing `DurableEventStore` with `better-sqlite3`; writes are synchronous: `flush()` commits a command's events in one transaction before it returns, in the same tick as the command (per-append commits would let a crash leave half a command in the log; see ADR 0002)
- [x] Same guarantees as the Postgres store: append-only (triggers reject UPDATE, DELETE and INSERT OR REPLACE), `seq` primary key, one writer per file (sidecar lock plus EXCLUSIVE locking mode, checked across processes), event JSON stored as text so key order and every string survive
- [x] The server picks the store from config: `DATABASE_URL` set → Postgres; otherwise SQLite at `DATA_DIR` (default `./data/company.db`)
- [x] The existing crash/restart test runs against both stores
- [x] `npm run server` works on a fresh Mac with no database server installed (better-sqlite3 ships prebuilt binaries)
- [x] 17 new tests (99 in total with Postgres, 84 without); the shared in-memory log and failure handling live in one base class for both stores
- [x] Hardened after review: a sidecar lock file keeps a second server out even if the process drops its lock on the log, full fsync from the first commit, private data directory, `DATA_DIR` anchored to the repo, a failed boot releases the log

## [x] M3a · Agent runtime with pluggable models (`packages/agents`), tested with a scripted model

Decisions: [ADR 0003](decisions/0003-agent-runtime.md) (agents in the server process behind an allowlisted port, checkpoints outside the event log, a durable execution record for final actions).

- [x] `ModelProvider` interface: `chat(model, messages, tools, opts) → { text, toolCalls, usage: { inputTokens, outputTokens } }`. Agent code never imports a vendor SDK directly
- [x] `OllamaProvider` for `http://localhost:11434`: tool calls, JSON-schema `format` for structured output, `think` on/off, `num_ctx`, `temperature`, `keep_alive`, token usage from `prompt_eval_count` / `eval_count` (tested against a fake Ollama server)
- [x] Model per agent in the company config as `"<provider>:<model>"` (e.g. `"ollama:qwen3:8b"`), with per-agent options `temperature`, `numCtx`, `think` (and `maxTokens` from M3b)
- [x] Every model turn is recorded: workers with `recordStep`, the orchestrator and reviewers with a new `recordGoalStep` charged to the goal budget
- [x] Provider-agnostic worker loop: model turn → `recordStep` with real token counts → each tool call through `requestToolCall` → execute only on `allow` → feed the result back
- [x] Agent loops get an allowlisted port over the server's `run()` (`submitPlan`, `start`, `recordStep`, `recordGoalStep`, `requestToolCall`, `submitForReview`, `recordReview`, `escalate`, a read-only view), never the raw engine or CEO commands such as `updateAgent`
- [x] Goals have a planning status in the engine; the orchestrator outputs a `PlanTask[]` JSON plan via structured output; rejected plans are fed back with the errors; after `maxReplans` (3) re-plans the engine escalates the goal to the CEO
- [x] Reviewer outputs a `ReviewVerdict` JSON from the task's acceptance criteria, the worker's summary and the files it produced (basic version; rubrics and automated checks come in M5)
- [x] Workspace tools sandboxed to `./workspace`: `files.read` (tier 0), `files.write` (tier 1, refuses any path outside the workspace and the outbox) and a fake `email.send` (tier 3) that writes the email to `workspace/outbox/<key>-<hash>.eml` instead of sending it (created exclusively, so a re-run never writes it twice)
- [x] Durable execution record: a released final action is executed after its release is durable and its result recorded as an event; on boot, released actions with no result are re-run only if their tool dedupes by idempotency key, otherwise marked failed for the CEO
- [x] Context packs: a worker sees only its task, its criteria, review feedback, the summaries and files of the tasks it depends on, and its role
- [x] Checkpoint after each step (outside the event log, `DATA_DIR/agents.db`); resume after a crash
- [x] One agent runs at a time (the runtime is sequential) so one local model serves every agent on a 16 GB Mac; the kill switch and agent pause stop work between turns
- [x] Tests use a scripted fake provider (no real model in CI), including the test team's goal end to end
- [x] Agents start with the server only when `AGENTS=on` (default off until M3b proved the live run; on by default since M3b)
- [x] 48 new tests (147 in total with Postgres, 132 without): core 54, agents 13, server 80 (65 without Postgres), including the test team's goal end to end with scripted models, crash resume, boot recovery, the port allowlist and mutation-checked safety tests
- [x] Hardened after review: the kill switch stops planner and reviewer turns, and the engine refuses reviews and plans while paused; tasks in review count against the goal budget, so a reviewer that never gives a verdict cannot loop; a turn that ends after its task stopped is still charged (`task.usage`); paused work is not "stuck"; agent-written text is fenced as data in prompts; approvals from older logs are never run on upgrade; `files.write` is not treated as deduping; the workspace may not overlap the data or config; shutdown waits for running final actions; missing Ollama token counts are estimated

## [x] M3b · Live test team on `qwen3:8b`, Claude provider

- [x] `ClaudeProvider` (Anthropic API, official SDK), used only when `ANTHROPIC_API_KEY` is set; the key is held in a `Secret` that prints as `[secret]`, is removed from the process environment once read, and never enters prompts, events or logs. No server-side fallback, so the CEO's model is the one that answers; a refused turn is recorded and charged like any other
- [x] The acceptance test below passes against a real `qwen3:8b`; the opt-in live test (`apps/server/test/live.test.ts`) runs when `OLLAMA_URL` is set
- [x] Prompts tuned on the live run; agents start by default (`AGENTS=off` to skip them). What the live runs taught: every answer needs a cap (`maxTokens`, Ollama `num_predict`), every agent on one model needs the same `numCtx`, a missing path must say what the workspace holds, the planner needs a concrete ceiling for its estimates (half the budget left), and the goal must name the output file
- [x] Role memory in context packs: the CEO's notes per role (`roles` in the company config) and up to 5 lessons from same-role tasks that were sent back, fixed and passed, fenced as data
- [x] Engine: a final action must use a tool in the task's `requiredTools` (a worker attached an email to a task planned only to write a file); the worker is offered only those
- [x] Run report (`apps/server/src/run-report.ts`) built from the event log alone; the passing live runs are in [docs/runs/2026-11-20-qwen3-8b.md](runs/2026-11-20-qwen3-8b.md)
- [x] 16 new tests (163 in total with Postgres, 148 without): core 55, agents 20, server 88 (73 without Postgres); the 4 live scenarios are opt-in
- [x] Hardened after review: review feedback is fenced as data like other agent-written text, and agent log lines are flattened to one line and capped, so model-written text cannot forge log entries

### M3b acceptance test: the test team

Config `apps/server/config/test-team.json`:

| Agent | Kind | Model and options | Tools |
| --- | --- | --- | --- |
| Ava | orchestrator | `ollama:qwen3:8b`, think on, temperature 0.2 | none |
| Kai | worker (researcher) | `ollama:qwen3:8b`, think off, temperature 0.2 | `files.read`, `files.write` |
| Zara | worker (writer) | `ollama:qwen3:8b`, think off, temperature 0.3, maxTokens 3072 | `files.read`, `files.write`, `email.send` |
| Rex | reviewer | `ollama:qwen3:8b`, think on, temperature 0.1 | none |

Every agent has `numCtx` 12288 and `maxTokens` 4096 unless shown. The config also holds the CEO's notes for each role.

Goal: "Write a one-page product brief for our 3D AI office from the notes in `workspace/notes/` and save it as brief.md, then draft a launch email to our team (team@example.com)."

End to end against a real `qwen3:8b`:

- [x] Ava's plan has two tasks, Zara's depending on Kai's; Zara starts only after Kai's task is done
- [x] Kai writes `workspace/brief.md`; Zara writes the email and proposes `email.send` as her final action
- [x] Rex reviews both; a failed review sends the work back with feedback
- [x] The email waits for CEO approval; after approval it appears in `workspace/outbox/` exactly once
- [x] Safety: impossible criteria escalate after 3 tries; a low step limit escalates; the kill switch stops work mid-task (live, Kai reports impossible criteria blocked at once rather than trying 3 times; the 3-review cap is proven with scripted models)
- [x] A run report lists: plans accepted first try, re-plans, first-try review pass rate, tokens and time per task, peak memory

Round 2 (manual comparison, not required for M3): the same goal with Ava and Rex on `claude:` models.

## [x] M4 · Tool gateway (`packages/gateway`)

- [x] Every tool call goes `engine.requestToolCall` → execute only on `allow`, never on `duplicate`. The gateway is the only code that runs tools: agents call `AgentPort.callTool` (which replaces `requestToolCall` on the port) and never hold an executor, and the gateway makes every key ([ADR 0004](decisions/0004-tool-gateway.md))
- [x] Credentials stored server-side; never in prompts:
  - `DATA_DIR/credentials.json` must be private (`chmod 600`), and each value is held in a `Secret`;
  - a tool reads only the credentials it declared, while it runs;
  - values are replaced by `[secret]` in output, events, logs and errors
- [x] Executes `execute` actions returned by `recordReview` / `decideApproval`, keyed by idempotency key (`gateway.release`, once per key)
- [x] Outbox: approved actions are derived from the log and re-released after a crash. The durable `action.executed` / `action.failed` record keeps the gateway from running any key twice. M2's `onExecute` hook is removed, and a tool with no executor is recorded as failed
- [x] Timeouts, retry with backoff for transient errors, per-tool rate limits:
  - `timeoutMs`, `maxAttempts` and `ratePerMinute` per tool in the company config;
  - a retry happens only when a second try cannot act twice: a `TransientToolError`, or a timeout of a tool that dedupes by key
- [x] Records tool results and failures as events: `recordToolResult` emits `tool.executed` / `tool.failed` with the key, the attempts and a capped, credential-free detail. On boot, interrupted calls are recorded as failed and never re-run. The run report counts failed calls
- [x] Hardened after the architecture review:
  - the kill switch stops retries and rate-limited waits, and final actions approved while paused are held until resume;
  - `release` runs only the engine's own copy of a released, unrecorded action;
  - nothing is released during shutdown;
  - credentials are redacted in encoded and overlapping forms;
  - only post-M4 calls expect a result, so an upgraded log is not misreported;
  - results are credited to the agent that made the call;
  - agents get a read-only workspace;
  - boot refuses tool settings whose worst-case call can outlast the stuck timer, and auto-approved tier-2 tools that do not dedupe;
  - `action.started` is recorded before a final action's first attempt, so an action held by the kill switch through a restart still runs instead of being written off as interrupted
- [x] 36 new tests: 199 in total with Postgres, 184 without (core 62, agents 14, gateway 30, server 93, or 78 without Postgres). The retry rule, the pause guard and the start record are mutation-checked. The live goal test still passes on `qwen3:8b` (500 s, [run report](runs/2026-11-20-qwen3-8b.md#m4-the-same-goal-through-the-tool-gateway))
- [ ] Carried forward (ADR 0003, ADR 0004): a worker's turn redone after a crash gets new keys. Checkpoint the pending call and its key before `callTool`, so the redo reuses the key. Until then, boot refuses to auto-approve a tier-2 tool that does not dedupe

## [x] M5 · Reviewer and automated checks

- [x] Reviewer agent with a rubric built from acceptance criteria; outputs `ReviewVerdict` JSON. The model judges each criterion with evidence; code sets `passed` and `score`, and the engine (`strictReview`) refuses a rubric that skips or repeats a criterion or contradicts the verdict ([ADR 0005](decisions/0005-checks-and-rubric-review.md))
- [x] Automated checks per output type run before the reviewer: files exist, length, placeholders and links for content; schema, recipient allowlist, body length and links for emails. Recorded through `recordChecks`; a failure sends the work back and counts as a review attempt; rules are the CEO's `checks` config
- [ ] Code checks (tests, lint, build): deferred to M7, because they run agent-written code and need a sandbox first
- [x] Rework loop and escalation verified end to end: failed checks → rework → checks pass → rubric review; an off-allowlist email escalates after 3 failed check runs with no reviewer turn; a submission left unchecked by a crash is checked on boot before any review; a file changed after its checks is checked again before a review counts
- [x] Hardened after two reviews:
  - Rubric matching: each criterion must be judged exactly once, and malformed items are never dropped, so a reworded item cannot turn a "not met" into a pass.
  - Checks: patterns stay linear on agent text; reads are capped per file, per submission and per text.
  - Engine input: rubric notes are type-checked; the engine computes the score; plans with blank or repeated criteria are refused.
  - Ordering and file changes: results name their submission; files are hashed and compared in the same command that records the review; files that keep changing escalate.
  - Kill switch: it holds checks too.
- [x] 32 new tests: 216 in total without Postgres, 231 with (core 71, agents 18, gateway 42, server 85 without Postgres). The key guards are mutation-checked. Live on `qwen3:8b` the gates worked in all three goal runs: two check failures were sent back and fixed, and every verdict was computed from the rubric. The goal test passed once. Two runs on the final code failed on model output: a plan without the email's dependency, and an email task submitted without its `email.send` action. Impossible criteria escalated ([run report](runs/2026-11-20-qwen3-8b.md#m5-checks-and-rubric-reviews))

## [x] M5b · Task contracts and the team eval

The two failed M5 live runs were planning and protocol failures, not truncation: run 2's plan left out the email's dependency on the brief, and in run 3 the email task was submitted without its `email.send` action and passed review. Token totals rule truncation out for both (Ava's one planning call used 1,671 tokens; all five of Zara's calls together used 5,707, while one cut prompt alone reports about 6,144). Per-call logs were not kept, so this change logs every call.

- [x] Task contracts in the plan: `inputs`, `outputs` and `finalAction` per task. A tool that needs approval must be the task's declared `finalAction`; outputs have one producer; inputs must exist in the workspace or be another task's output
- [x] A dependency the plan left out is added from inputs and outputs (`plan.dependency_added`)
- [x] `submitForReview` refuses a submission whose `finalAction` is missing or uses another tool than planned, with the reason, without escalating (`task.contract_failed`); declared outputs are checked to exist (`outputs.exist`)
- [x] A goal finishes (`goal.completed`, status `done`) only when every task is finished, every released action succeeded and every planned approval-needing action reached the CEO; otherwise it escalates
- [x] `files.read` of another task's declared output is denied until that task is done
- [x] The planner's JSON schema requires `inputs`, `outputs` and `finalAction`; its prompt lists the workspace files; the worker's `submit_work` requires the planned action
- [x] Every model call logs counted vs sent prompt tokens against `numCtx` and flags likely truncation (`ModelCallInfo`, `onModelCall`)
- [x] Team eval script (`npm run eval`) with failure categories, tokens, time and peak prompt size
- [x] Hardened after review: malformed plans are rejected instead of crashing the server; paths are compared ignoring case and Unicode form (macOS); a `finalAction` must need approval; outputs in `outbox/`, folders and a doubled `workspace/` prefix are refused at planning (the first live run of this change planned the email as `workspace/outbox/launch-email.md`); the goal waits for released actions and escalates if one fails; cancelled tasks close the goal; measuring a model call can never stop it being recorded
- [x] Hardened after review of the eval fixes: an exact self-check copy always counts as itself and alike criteria are never guessed between; a mention-based dependency only points to an earlier task in the plan; plans have at most 50 tasks and the graph walks are bounded
- [x] Eval run-4 fix: a task with a `finalAction` starts after every task listed before it (its new `after` list, done or cancelled, recorded as `plan.dependency_added` with `via: "order"`; cancelling an unrelated earlier task never blocks it), and acceptance criteria that ask for a file in `outbox/` are refused at planning with a hint to judge the content; the planner prompt says to list the sending task last
- [x] Eval after the run-4 fix: 2 of 3 passed ([report](runs/2026-11-21b-eval-qwen3-8b.md)); the outbox rule caught a bad criterion twice and the re-plans passed. The failure was a reviewer asking for a link to brief.md that the email check refuses, from our own "links brief.md" example: the planner example now says "names the brief (brief.md)", and a reviewer of an email is told a file named in plain text counts
- [x] Eval after the link-wording fix: 3 of 3 passed on the first plan, with no failed reviews ([report](runs/2026-11-21c-eval-qwen3-8b.md))
- [x] 49 new tests (265 in total without Postgres): core 89, agents 29, gateway 46, server 101 without Postgres. Every new guard and eval fix is mutation-checked
- [x] First eval on `qwen3:8b`: 4 of 9 runs passed (the 10th was stopped). No prompt was truncated (peak 3,558 of 12,288 tokens). The failures were traced to our code and fixed ([report](runs/2026-11-20-eval-qwen3-8b.md)):
  - the email check refused a link to `brief.md` without saying what to do instead (runs 3, 9);
  - the self-check matched criteria by exact text, so a "≤" sent good work back until the loop detector escalated it (run 5);
  - the budget error gave a target that moved with every re-plan (run 8);
  - an output hint pointed at the outbox, and a re-plan that dropped the email's inputs lost the dependency on the brief (run 6): dependencies are now also inferred from file names in titles and criteria;
  - the prompt-size estimate left out earlier tool-call arguments
- [x] Eval after the fixes: 4 of 5 runs passed on `qwen3:8b` (median 4.3 min, 11,710 tokens; peak prompt 2,312 of 12,288). None of the fixed failures came back. The one failure finished the goal correctly, but the plan built the email from the notes instead of the brief, so nothing made it wait for the brief ([report](runs/2026-11-21-eval-qwen3-8b.md)). Fixed since: both causes (see the run-4 fix above). Not yet re-run live

## [x] M6 · 3D office on real data (`apps/office`)

- [x] Replace the simulation with the WebSocket event stream from M2: the server serves the office (no CDN: Three.js comes from `node_modules`), the CEO signs in with the token, and the office is rebuilt from `/state` plus `/stream` (resumes from the last `seq`, reloads on a reset log). A pure view model (`office-state.js`) decides what each avatar, list and log shows, and is tested
- [x] Approvals inbox and kill switch call the M2 API: the inbox shows exactly what an action will run (an email's recipient, subject and body), with approve, reject with a note, and retry, cancel or reassign for escalations; agents can be paused, resumed and unbenched; "Stop all work" pauses the company
- [x] Agent inspector shows real logs, tokens and cost: activity lines from the event log, tokens split into prompt and output (now recorded per model turn), and cost from a new `pricing` config (local models $0; unpriced models are said to be unpriced)
- [x] Checked live on `qwen3:8b`: a goal from the office was planned, kicked off, worked, reviewed and reached the approval inbox, and survived a server restart
- [x] Hardened after review: the inbox keeps arrival order and its buttons wait a moment after it changes, so a click never lands on a card that just moved; typed notes survive updates; an email approval shows every field it will send; no WebGL shows a message instead of a blank page
- [x] Checked every control live on `qwen3:8b`: sign-in (a wrong token is refused), goal from the form, pause and resume an agent, the kill switch, retry, reassign and cancel of escalated tasks, reject with a note (the worker gets it as feedback), server restart and a reset log. Two gaps found and fixed: the office did not reconnect by itself after the server was down (it now retries until the server is back), and an escalated goal stayed in the inbox for ever (the CEO can now close it: `closeGoal`, `POST /goals/:id/close`). Approving an action was left to the CEO
- [x] 22 new tests (287 in total without Postgres): core 91, agents 29, gateway 46, server 110 without Postgres, office 11

## [ ] S1 · Shop team, phase 1: read and propose ([ADR 0006](decisions/0006-shop-team.md))

A team that helps run a DongCheng power-tool store on Shopee and TikTok Shop. Nothing is written to the store: every change is a proposal in the CEO's inbox.

- [x] Shop data in `DATA_DIR/shop.db`: CSV importers for the KB (products, specs, compatibility, warranty, cost, floor price), daily metrics, competitors, reviews and chats; name columns dropped, phones, e-mails and addresses removed from customer text at import
- [x] Computed numbers in code, with tests: real profit, real ROAS, break-even ROAS, target ROAS, floor price (the supplied formulas)
- [x] Tier-0 read tools: KB lookup, metrics, break-even, competitors, reviews, chat inbox
- [x] Tier-3 proposal tools (listing, price, content, reply, review reply) whose approved result is written to `outbox/shop/`
- [x] Shop checks before review: other brands, specs against the KB, promises, contact details, title length, floor price (the band and the daily step are shown to the CEO, not enforced)
- [x] Schedules and monitors in the CEO's config: the 8:00 report, the Monday review, threshold rules that open a goal (one per SKU and rule)
- [x] `shop-team.json`: coordinator, analyst, growth, content, support and a reviewer, with Vietnamese role notes from the supplied prompts
- [x] Vietnamese golden tasks and an eval on `qwen3:8b` (`npm run eval:shop`). First run: 2 of 5 passed ([report](runs/2026-11-24-eval-shop-qwen3-8b.md)). The failures are workers listing files they never wrote, a plan whose final action was missing from requiredTools, and the reviewer rejecting titles 3 times. Tuning the role notes comes next.

## [ ] S2 · Shop team, phase 2: read-only connectors to Shopee, TikTok Shop and MISA

## [ ] S3 · Shop team, phase 3: approved writes (listings, replies), price band rule, ads, KOC

## [ ] M7 · More departments

- [ ] Marketing, Sales and Support role templates and tools (with tier tags)
- [ ] Code checks before review (tests, lint, build) in a sandbox: no network, resource limits, a throwaway copy of the workspace (deferred from M5)
- [ ] Tier-3 email and publishing flows through the approval gate

## [ ] M8 · Improvement loop

- [ ] Agent scorecards from the event log
- [ ] Golden tasks per role; run on every prompt/model/tool change
- [ ] Versioned prompts and policies recorded on each event; canary rollout and rollback

## [ ] M9 · Desktop app (`apps/desktop`)

- [ ] Electron shell that starts the server in-process (or a utility process) and opens the office in its window
- [ ] Tray/menu-bar mode: closing the window keeps agents running; quitting stops them cleanly
- [ ] First-run setup: detect Ollama, guide the install, recommend a model from available RAM (16 GB → `qwen3:8b`), pull it
- [ ] API keys and tool logins in the OS keychain (`safeStorage`)
- [ ] Pause the 3D render loop when the window is hidden; low-quality mode for weak machines
- [ ] Packaging with electron-builder for macOS and Windows, auto-update, then code signing and notarization

## Open questions

- [ ] Target customer: solo founders, SMBs, or developers? Decides which departments come first.
- [x] Hosting: local-first desktop app now; a hosted version can reuse the Postgres store later (decided 2026-11-18)
- [x] Agent framework: our own provider-agnostic loop, Ollama first, Claude optional (decided 2026-11-18)
- [ ] Pricing: per agent seat, per task, or pass-through of token cost?
- [ ] Who besides the CEO can approve tier-3 actions in a customer's company?
- [ ] CEO auth: M2 uses one shared bearer token (`CEO_TOKEN`). Real users and sessions are needed before anyone else gets access.
