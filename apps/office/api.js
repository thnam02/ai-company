// Talks to the company server (M6): GET /state, the CEO's commands, and the
// /stream WebSocket. The page is served by the same server, so every request
// is same-origin. The CEO token lives in sessionStorage (gone when the tab
// closes) and is sent as a Bearer header; only the WebSocket, which cannot
// carry headers, sends it in its URL, as the server expects.

const TOKEN_KEY = 'ai-company.ceoToken';
/** Close codes from apps/server/src/stream.ts. */
const CLOSE_AHEAD_OF_LOG = 4409;

export const token = {
  get: () => {
    try {
      return sessionStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  },
  set: (value) => {
    try {
      sessionStorage.setItem(TOKEN_KEY, value);
    } catch {}
  },
  clear: () => {
    try {
      sessionStorage.removeItem(TOKEN_KEY);
    } catch {}
  },
};

export class AuthError extends Error {}

async function request(method, path, body) {
  const t = token.get();
  if (!t) throw new AuthError('no token');
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${t}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  if (res.status === 401) throw new AuthError('unauthorized');
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${res.status} ${res.statusText}`);
  return json;
}

export const api = {
  state: () => request('GET', '/state'),
  createGoal: (text, budgetTokens) => request('POST', '/goals', { text, budgetTokens }),
  closeGoal: (goalId, note) => request('POST', `/goals/${encodeURIComponent(goalId)}/close`, note ? { note } : {}),
  decide: (taskId, approved, note) => request('POST', `/tasks/${encodeURIComponent(taskId)}/approval`, { approved, ...(note ? { note } : {}) }),
  resolve: (taskId, resolution) => request('POST', `/tasks/${encodeURIComponent(taskId)}/resolve`, resolution),
  agent: (agentId, action) => request('POST', `/agents/${encodeURIComponent(agentId)}/${action}`),
  company: (action, reason) => request('POST', `/company/${action}`, reason ? { reason } : {}),
};

/**
 * Keeps the office in sync: loads /state, streams events from shortly before
 * it (for the activity logs), and reloads /state (debounced) after new events.
 * Reconnects with the last seq it saw, so no event is missed or repeated.
 *
 * @param {{ onState: (s: any) => void, onEvent: (e: any, live: boolean) => void, onStatus: (s: string) => void, onAuthFailed: () => void, onReset?: () => void, history?: number }} hooks
 */
export function connect(hooks) {
  const history = hooks.history ?? 400;
  let lastSeq = 0;
  let liveFrom = Infinity;
  let ws = null;
  let stopped = false;
  let retry = 0;
  let refreshTimer = null;
  let reconnectTimer = null;

  const refresh = async () => {
    try {
      const s = await api.state();
      hooks.onState(s);
      return s;
    } catch (err) {
      if (err instanceof AuthError) {
        stop();
        hooks.onAuthFailed();
      } else hooks.onStatus('offline');
      return null;
    }
  };
  const scheduleRefresh = () => {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh();
    }, 250);
  };

  const open = (since) => {
    if (stopped) return;
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${scheme}://${location.host}/stream?since=${since}&token=${encodeURIComponent(token.get() ?? '')}`);
    ws.onopen = () => {
      retry = 0;
      hooks.onStatus('live');
    };
    ws.onmessage = (msg) => {
      let e;
      try {
        e = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (typeof e?.seq !== 'number' || e.seq <= lastSeq) return;
      lastSeq = e.seq;
      hooks.onEvent(e, e.seq > liveFrom);
      if (e.seq > liveFrom) scheduleRefresh();
    };
    ws.onclose = async (ev) => {
      ws = null;
      if (stopped) return;
      hooks.onStatus('reconnecting');
      if (ev.code === CLOSE_AHEAD_OF_LOG) {
        // The server has a different (newer or reset) log: start over.
        lastSeq = 0;
        hooks.onReset?.();
        await start();
        return;
      }
      // A refused upgrade looks like any other drop; /state says if the token is still good.
      const s = await refresh();
      if (stopped) return;
      const delay = Math.min(10_000, 500 * 2 ** retry++);
      // Server down: start over (load /state, then stream from the last seq) until it is back.
      reconnectTimer = setTimeout(s ? () => open(lastSeq) : start, delay);
    };
  };

  const start = async () => {
    const s = await refresh();
    if (!s) {
      if (!stopped) reconnectTimer = setTimeout(start, Math.min(10_000, 500 * 2 ** retry++));
      return;
    }
    liveFrom = s.seq;
    open(lastSeq || Math.max(0, s.seq - history));
  };

  const stop = () => {
    stopped = true;
    clearTimeout(refreshTimer);
    clearTimeout(reconnectTimer);
    ws?.close();
  };

  start();
  return { stop, refresh };
}
