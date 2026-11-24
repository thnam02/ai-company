import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fail, normalizePath, ok, type Outcome, type PlanTask, type Resolution, type Result, type ReviewVerdict, type Submission, type TaskState, type TokenSplit, type WorkflowEngine } from '@ai-company/core';
import type { AgentPort, AgentView, CompanyView, ToolAccess } from '@ai-company/agents';
import { ToolGateway, ToolRegistry, checkSubmission, fingerprint, isProposalTool, shopChecks, type CheckSettings, type CredentialStore, type GatewayOptions, type ShopData, type ToolSettings, type Workspace } from '@ai-company/gateway';
import type { DurableEventStore } from './durable-store.ts';
import { attachEventStream, type EventStream } from './stream.ts';
import { UsageTally, type Pricing } from './usage.ts';

export interface ServerOptions {
  engine: WorkflowEngine;
  /** Must be the engine's own store. */
  store: DurableEventStore;
  /** Bearer token for the CEO. Never logged, never put in events. */
  ceoToken: string;
  /**
   * The tools the gateway can run (ADR 0004): agents' calls and released
   * final actions. A tool with no executor here is recorded as failed when
   * used. Results are recorded through the engine, never sent to the HTTP caller.
   */
  tools?: ToolRegistry;
  /** Tool credentials, held by the gateway only (invariant 6). */
  credentials?: CredentialStore;
  /** The workspace whose files the automated checks read (gate 3). Without it only emails are checked. */
  workspace?: Workspace;
  /** Check rules from the company config. */
  checks?: CheckSettings;
  /** The shop's data (ADR 0006): shop proposals are checked against its KB and policies. */
  shop?: ShopData;
  /** Per-tool timeout, attempts and rate limit from the company config. */
  toolSettings?: Record<string, Partial<ToolSettings>>;
  /** Test hooks for the gateway (clock, sleep, keys). */
  gatewayHooks?: Pick<GatewayOptions, 'now' | 'sleep' | 'random' | 'newKey'>;
  /** Called once if the event store fails. The process should exit and rebuild from the log. */
  onFatal?: (err: Error) => void;
  log?: (message: string) => void;
  maxBodyBytes?: number;
  /** WebSocket ping interval used to drop dead clients. Default 30 s. */
  heartbeatMs?: number;
  /** The CEO's prices per model (USD per million tokens), for the cost shown in /state. */
  pricing?: Pricing;
  /**
   * The office page and its scripts (M6), by URL path. Served to anyone who
   * can reach the server, without the token: they hold no data. Everything
   * the page shows comes from the API, which needs the token.
   */
  office?: ReadonlyMap<string, OfficeFile>;
}

export interface OfficeFile {
  body: string | Buffer;
  type: string;
}

/**
 * The office loads only its own files; scripts come only from this server
 * (Three.js is served locally, no CDN), and no other origin can frame it.
 * Inline styles are allowed (the page builds styled HTML); inline scripts are not.
 * Older Safari does not count ws:// as 'self', so the page's own host is named
 * for the stream too, but only when the Host header is a plain host[:port].
 */
function officeCsp(host: string | undefined): string {
  const ws = host && /^[A-Za-z0-9.\-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(host) ? ` ws://${host} wss://${host}` : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src 'self'${ws}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}
const OFFICE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-cache',
};

export interface CompanyServer {
  http: Server;
  stream: EventStream;
  /**
   * The command queue. Runs `fn` (synchronous engine work), then waits until
   * every event it emitted is durable. Anything that leaves the process —
   * responses, stream messages, gateway actions, an agent acting on an
   * `allow` — must come from `fn`'s return value, and only after this
   * resolves. Reading engine state after the await may include other
   * commands' events that are not durable yet.
   */
  run<T>(fn: () => T): Promise<T>;
  /** The only way agents reach the company: allowlisted engine commands through `run` (ADR 0003). */
  readonly agentPort: AgentPort;
  /**
   * After a crash: records interrupted tool calls as failed and executes (or
   * gives up on) every released final action with no recorded result. Call
   * once on boot, before agents start.
   */
  recover(): Promise<void>;
  /** Gate 3 for any submission still waiting for its checks (the stuck timer retries them). */
  runPendingChecks(): Promise<void>;
  /** True once the store has failed; the server then refuses all work. */
  readonly failed: boolean;
  close(): Promise<void>;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Handler = (ctx: { params: string[]; body: any; url: URL }) => Promise<{ status?: number; body: unknown }>;

export function createCompanyServer(options: ServerOptions): CompanyServer {
  const { engine, store } = options;
  if (engine.store !== store) throw new Error('store must be the engine\'s own store');
  if (!options.ceoToken) throw new Error('a CEO token is required');
  const log = options.log ?? ((m: string) => console.error(m));
  const maxBody = options.maxBodyBytes ?? 64 * 1024;
  const tokenDigest = digest(options.ceoToken);
  const pricing = options.pricing ?? {};
  const usage = new UsageTally(pricing);
  let failure: Error | null = null;

  /** Header only, except for the stream upgrade: browsers cannot set headers on a WebSocket. */
  const authorized = (req: IncomingMessage, url: URL, allowQueryToken = false): boolean => {
    const header = req.headers.authorization;
    const presented = header?.startsWith('Bearer ') ? header.slice(7) : allowQueryToken ? url.searchParams.get('token') : null;
    return typeof presented === 'string' && timingSafeEqual(digest(presented), tokenDigest);
  };

  const goFatal = (err: unknown) => {
    if (failure) return;
    failure = err instanceof Error ? err : new Error(String(err));
    // Drop pending events and cancel queued flushes: nothing more reaches the log.
    store.abort(failure);
    log(`fatal: ${failure.message}; refusing all work until restart`);
    options.onFatal?.(failure);
  };
  store.onFailure(goFatal);

  const run = async <T>(fn: () => T): Promise<T> => {
    if (failure) throw new HttpError(503, 'server is restarting');
    let value: T;
    try {
      value = fn();
    } catch (err) {
      // A throwing command may have appended events that were never applied.
      // Flushing them would make the log disagree with memory (and could make
      // it unbootable), so the process stops without writing them.
      goFatal(err);
      throw err;
    }
    try {
      await store.flush();
    } catch (err) {
      goFatal(err);
      throw err;
    }
    return value;
  };

  /** Engine refusals become 404 (unknown id) or 409 (not allowed now). */
  const command = async <T>(fn: () => Result<T>): Promise<T> => {
    const r = await run(fn);
    if (!r.ok) throw new HttpError(r.error.startsWith('unknown ') ? 404 : 409, r.error);
    return r.value;
  };

  // The tool gateway reaches the engine only through the command queue, so
  // it runs a tool only once the `allow` (or the release) is durable.
  const gateway = new ToolGateway({
    engine: {
      requestToolCall: (taskId, agentId, call, reads) => run(() => engine.requestToolCall(taskId, agentId, call, reads)),
      recordToolResult: (taskId, key, result) => run(() => engine.recordToolResult(taskId, key, result)),
      recordActionResult: (taskId, key, result) => run(() => engine.recordActionResult(taskId, key, result)),
      recordActionStarted: (taskId, key) => run(() => engine.recordActionStarted(taskId, key)),
      pendingToolCalls: () => run(() => engine.pendingToolCalls()),
      pendingActions: () => run(() => engine.pendingActions()),
      isPaused: () => run(() => engine.isCompanyPaused()),
      awaitingChecks: () => run(() => engine.awaitingChecks()),
      recordChecks: (taskId, submission, results, files) => run(() => engine.recordChecks(taskId, submission, results, files)),
    },
    checks: (submitted) => {
      const checked = checkSubmission(submitted, options.workspace ?? null, options.checks);
      // The shop's hard rules, as code, on every shop proposal (ADR 0006).
      // Fail closed: a shop proposal cannot pass on a server without shop data.
      if (options.shop) return { ...checked, results: [...checked.results, ...shopChecks(submitted.finalAction, options.shop)] };
      if (submitted.finalAction && isProposalTool(submitted.finalAction.tool)) {
        return { ...checked, results: [...checked.results, { name: 'shop.data', ok: false, detail: 'this server has no shop data (no "shop" section in the company config), so the shop rules cannot be checked' }] };
      }
      return checked;
    },
    tools: options.tools ?? new ToolRegistry(),
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.toolSettings ? { settings: options.toolSettings } : {}),
    ...options.gatewayHooks,
    log: (m) => log(`[gateway] ${m}`),
  });

  /** Hands a released action (durable by now) to the gateway without making the caller wait. */
  const release = (outcome: Outcome, taskId: string): void => {
    if (outcome.execute) void gateway.release(taskId, outcome.execute);
  };

  // Allowlisted agent commands (ADR 0003). Each runs through the command
  // queue, so an agent sees a result (e.g. a tool `allow`) only once it is durable.
  const agentPort: AgentPort = Object.freeze({
    view: () => run(() => agentView(engine, gateway)),
    // The engine does no I/O: the server says which of the plan's inputs exist, and which outputs cannot be written.
    submitPlan: (goalId: string, orchestratorId: string, plan: PlanTask[]) =>
      run(() => {
        const workspace = options.workspace ?? null;
        return engine.submitPlan(goalId, orchestratorId, plan, {
          existingFiles: existingInputs(plan, workspace),
          outputProblems: outputProblems(plan, workspace),
          ...(workspace ? { reservedFolders: [['outbox', 'outbox/ is written only by approved email.send actions']] as [string, string][] } : {}),
        });
      }),
    start: (taskId: string, agentId: string) => run(() => engine.start(taskId, agentId)),
    recordStep: (taskId: string, agentId: string, tokens: number, split?: TokenSplit) => run(() => engine.recordStep(taskId, agentId, tokens, split)),
    recordGoalStep: (goalId: string, agentId: string, tokens: number, split?: TokenSplit) => run(() => engine.recordGoalStep(goalId, agentId, tokens, split)),
    callTool: (taskId: string, agentId: string, tool: string, input: unknown) => gateway.call(taskId, agentId, tool, input),
    submitForReview: async (taskId: string, agentId: string, submission: Submission): Promise<Result<TaskState>> => {
      const r = await run(() => engine.submitForReview(taskId, agentId, submission));
      // Gate 3 runs before any reviewer sees the work; the worker learns the outcome from its task.
      if (r.ok) await gateway.runPendingChecks();
      return r;
    },
    recordReview: async (taskId: string, reviewerId: string, verdict: ReviewVerdict): Promise<Result<TaskState>> => {
      // A verdict is about the checked files. They are compared and the review
      // recorded in one synchronous step, so nothing can write in between.
      let changed = false;
      const r = await run((): Result<Outcome> => {
        const checked = engine.checkedFiles(taskId);
        if (checked) {
          const now = fingerprint(checked.artifacts, options.workspace ?? null);
          const differ = [...new Set([...Object.keys(checked.files), ...Object.keys(now)])].filter((p) => checked.files[p] !== now[p]);
          if (differ.length) {
            const reset = engine.resetChecks(taskId, `changed after their checks: ${differ.join(', ')}`);
            if (!reset.ok) return reset;
            changed = true;
            return fail(`${differ.join(', ')} changed after the automated checks, so the work is checked again; review the new version`);
          }
        }
        return engine.recordReview(taskId, reviewerId, verdict);
      });
      if (changed) {
        log(`files of task ${taskId} changed after their checks; checking again`);
        await gateway.runPendingChecks();
      }
      if (!r.ok) return r;
      release(r.value, taskId);
      return ok(r.value.state);
    },
    escalate: (taskId: string, agentId: string, reason: string) =>
      run((): Result<TaskState> => {
        const t = engine.getTask(taskId);
        if (!t) return fail(`unknown task "${taskId}"`);
        if (t.ownerId !== agentId) return fail('only the task owner can escalate it');
        const name = engine.getAgent(agentId)?.name ?? agentId;
        return engine.escalate(taskId, `${name}: ${String(reason).slice(0, 500)}`);
      }),
  });

  const routes: [string, RegExp, Handler][] = [
    [
      'GET',
      /^\/state$/,
      async () => ({
        body: await run(() => {
          usage.catchUp(store);
          return { ...snapshot(engine), usage: usage.snapshot(), pricing };
        }),
      }),
    ],
    [
      'GET',
      /^\/events$/,
      async ({ url }) => {
        const since = parseSeq(url.searchParams.get('since'));
        await run(() => undefined);
        return { body: store.since(since).filter((e) => e.seq <= store.durableSeq).slice(0, 1000) };
      },
    ],
    [
      'POST',
      /^\/goals$/,
      async ({ body }) => {
        if (typeof body.text !== 'string' || typeof body.budgetTokens !== 'number') {
          throw new HttpError(400, 'expected { text: string, budgetTokens: number }');
        }
        return { status: 201, body: await command(() => engine.createGoal(body.text, body.budgetTokens)) };
      },
    ],
    [
      'POST',
      /^\/goals\/([^/]+)\/close$/,
      async ({ params: [goalId], body }) => {
        if (body.note !== undefined && typeof body.note !== 'string') throw new HttpError(400, 'expected { note?: string }');
        return { body: await command(() => engine.closeGoal(goalId, body.note)) };
      },
    ],
    [
      'POST',
      /^\/tasks\/([^/]+)\/approval$/,
      async ({ params: [taskId], body }) => {
        if (typeof body.approved !== 'boolean' || (body.note !== undefined && typeof body.note !== 'string')) {
          throw new HttpError(400, 'expected { approved: boolean, note?: string }');
        }
        const outcome = await command(() => engine.decideApproval(taskId, { approved: body.approved, note: body.note }));
        release(outcome, taskId);
        return { body: { state: outcome.state } };
      },
    ],
    [
      'POST',
      /^\/tasks\/([^/]+)\/resolve$/,
      async ({ params: [taskId], body }) => {
        const resolution = parseResolution(body);
        return { body: { state: await command(() => engine.resolveEscalation(taskId, resolution)) } };
      },
    ],
    [
      'POST',
      /^\/agents\/([^/]+)\/(pause|resume|unbench)$/,
      async ({ params: [agentId, action] }) => {
        // The response is read inside the command, so it shows this command's result, durable once `command` resolves.
        const agent = await command(() => {
          const r = action === 'pause' ? engine.pauseAgent(agentId) : action === 'resume' ? engine.resumeAgent(agentId) : engine.unbenchAgent(agentId);
          return r.ok ? ok(engine.getAgent(agentId)) : r;
        });
        return { body: { agent } };
      },
    ],
    [
      'POST',
      /^\/company\/(pause|resume)$/,
      async ({ params: [action], body }) => {
        if (body.reason !== undefined && typeof body.reason !== 'string') throw new HttpError(400, 'reason must be a string');
        const companyPaused = await command(() => {
          const r = action === 'pause' ? engine.pauseCompany(body.reason || undefined) : engine.resumeCompany();
          return r.ok ? ok(engine.isCompanyPaused()) : r;
        });
        // Final actions approved while paused were held; they run now.
        if (!companyPaused) gateway.resume().catch((err) => log(`[gateway] could not resume held actions: ${err instanceof Error ? err.message : String(err)}`));
        return { body: { companyPaused } };
      },
    ],
  ];

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/health') {
      return send(res, failure ? 503 : 200, { ok: !failure });
    }
    const page = req.method === 'GET' || req.method === 'HEAD' ? options.office?.get(url.pathname) : undefined;
    if (page) {
      res.writeHead(200, { ...OFFICE_HEADERS, 'content-security-policy': officeCsp(req.headers.host), 'content-type': page.type, 'content-length': Buffer.byteLength(page.body) });
      res.end(req.method === 'HEAD' ? undefined : page.body);
      return;
    }
    if (!authorized(req, url)) return send(res, 401, { error: 'unauthorized' });
    if (failure) return send(res, 503, { error: 'server is restarting' });

    const matchingPath = routes.filter(([, pattern]) => pattern.test(url.pathname));
    const route = matchingPath.find(([method]) => method === req.method);
    if (!route) return send(res, matchingPath.length ? 405 : 404, { error: matchingPath.length ? 'method not allowed' : 'not found' });

    try {
      const body = req.method === 'POST' ? await readJson(req, maxBody) : {};
      const params = route[1].exec(url.pathname)!.slice(1).map(decodeParam);
      const result = await route[2]({ params, body, url });
      send(res, result.status ?? 200, result.body);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      log(`request failed: ${req.method} ${url.pathname}: ${err instanceof Error ? err.message : String(err)}`);
      send(res, 500, { error: 'internal error' });
    }
  };

  const http = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    });
  });

  const stream = attachEventStream(http, {
    store,
    authorize: (req, url) => authorized(req, url, true),
    isFailed: () => failure !== null,
    heartbeatMs: options.heartbeatMs,
  });

  return {
    http,
    stream,
    run,
    agentPort,
    recover: () => gateway.recover(),
    runPendingChecks: () => gateway.runPendingChecks(),
    get failed() {
      return failure !== null;
    },
    async close() {
      // Tool calls and released actions that are running finish and record
      // their results before the server (and then the store) closes.
      await gateway.close();
      await stream.close();
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}

/** The plan's inputs that exist in the workspace (files or folders), in their normalised form. */
function existingInputs(plan: PlanTask[], workspace: Workspace | null): string[] {
  if (!workspace || !Array.isArray(plan)) return [];
  const inputs = plan.flatMap((t) => (t && typeof t === 'object' && Array.isArray(t.inputs) ? t.inputs.slice(0, 50) : []));
  return [...new Set(inputs.map(normalizePath).filter((p): p is string => p !== null))].filter((p) => {
    try {
      return existsSync(workspace.resolve(p));
    } catch {
      return false;
    }
  });
}

/**
 * Declared outputs no worker could produce with files.write, and why: the
 * task would fail its checks however good the work. Paths in normalised form.
 */
function outputProblems(plan: PlanTask[], workspace: Workspace | null): [string, string][] {
  if (!workspace || !Array.isArray(plan)) return [];
  const outputs = plan.flatMap((t) => (t && typeof t === 'object' && Array.isArray(t.outputs) ? t.outputs.slice(0, 50) : []));
  const problems: [string, string][] = [];
  for (const p of new Set(outputs.map(normalizePath).filter((x): x is string => x !== null))) {
    // The workspace root is often called workspace/; a path that starts with it again is almost always a mistake.
    let parts = p.split('/');
    while (parts.length > 1 && parts[0].toLowerCase() === 'workspace' && !existsSync(join(workspace.root, parts[0]))) parts = parts.slice(1);
    const meant = parts.join('/');
    const doubled = meant !== p;
    let full: string;
    try {
      full = workspace.resolve(meant);
    } catch (e) {
      problems.push([p, (e as Error).message]);
      continue;
    }
    // Judge the path it was meant to be, so the hint never points at another bad path (eval run 6).
    if (workspace.isOutbox(full)) problems.push([p, 'outbox/ is written only by approved email.send actions; an email is the task\'s finalAction, not an output file']);
    else if (statSync(full, { throwIfNoEntry: false })?.isDirectory()) problems.push([p, 'is a folder; list the files the task writes']);
    else if (doubled) problems.push([p, `paths are relative to the workspace: write ${meant}, not ${p}`]);
  }
  return problems;
}

/** Everything the 3D office needs to draw the company, plus the seq to resume the stream from. */
export function snapshot(engine: WorkflowEngine) {
  return {
    seq: engine.store.size,
    companyPaused: engine.isCompanyPaused(),
    agents: engine.listAgents(),
    goals: engine.listGoals(),
    tasks: engine.listTasks(),
  };
}

/**
 * What agents may see: the snapshot plus, per agent, what policy lets it do
 * with each tool, and the input schema of every tool the gateway can run.
 */
function agentView(engine: WorkflowEngine, gateway: ToolGateway): CompanyView {
  const agents: AgentView[] = engine.listAgents().map((a) => {
    const toolAccess: Record<string, ToolAccess> = {};
    for (const tool of a.tools) {
      const d = engine.policy.check(a, tool);
      if (d.kind === 'allow') toolAccess[tool] = 'call';
      else if (d.kind === 'needs_approval') toolAccess[tool] = 'final';
    }
    return { ...a, toolAccess };
  });
  const schemas = new Map(gateway.describe().map((t) => [t.name, t]));
  const tools = engine.policy.listTools().map((t) => {
    const runnable = schemas.get(t.name);
    return runnable ? { ...t, runnable: { description: runnable.description, parameters: runnable.parameters } } : t;
  });
  return { ...snapshot(engine), agents, tools };
}

function parseResolution(body: any): Resolution {
  if (body.kind === 'retry' || body.kind === 'cancel') return { kind: body.kind };
  if (body.kind === 'reassign' && typeof body.ownerId === 'string') return { kind: 'reassign', ownerId: body.ownerId };
  throw new HttpError(400, 'expected { kind: "retry" | "cancel" } or { kind: "reassign", ownerId: string }');
}

export function parseSeq(raw: string | null): number {
  if (raw === null || raw === '') return 0;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'since must be a non-negative integer');
  return Number(raw);
}

function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'malformed path');
  }
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(text);
}

async function readJson(req: IncomingMessage, limit: number): Promise<any> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) throw new HttpError(413, 'body too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'body must be a JSON object');
  return parsed;
}
