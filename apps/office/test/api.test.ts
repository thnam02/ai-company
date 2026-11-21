import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

// api.js runs in the browser: give it the globals it uses, all fake.
class FakeSocket {
  static all: FakeSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  close() {}
}
let serverUp = true;
const store = new Map<string, string>([['ai-company.ceoToken', 'test-token-0123456789']]);
Object.assign(globalThis, {
  location: { protocol: 'http:', host: '127.0.0.1:4100' },
  sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
  WebSocket: FakeSocket,
  fetch: async () => {
    if (!serverUp) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ seq: 10 }) };
  },
});
const { connect } = await import('../api.js');

const settle = () => new Promise((r) => setImmediate(r));

describe('the office stays connected (M6)', () => {
  test('after the server goes away and comes back, the office reconnects by itself', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const statuses: string[] = [];
      const conn = connect({ onState: () => {}, onEvent: () => {}, onStatus: (s: string) => statuses.push(s), onAuthFailed: () => assert.fail('not an auth failure') });
      await settle();
      assert.equal(FakeSocket.all.length, 1);
      FakeSocket.all[0].onopen!();
      FakeSocket.all[0].onmessage!({ data: JSON.stringify({ seq: 11, type: 'x' }) });

      // The server stops: the stream drops and /state fails.
      serverUp = false;
      FakeSocket.all[0].onclose!({ code: 1006 });
      await settle();
      assert.equal(statuses.at(-1), 'offline');

      // It keeps trying while the server is down ...
      mock.timers.tick(10_000);
      await settle();
      assert.equal(FakeSocket.all.length, 1);
      // ... and once it is back, opens the stream again from the last event it saw.
      serverUp = true;
      for (let i = 0; i < 5 && FakeSocket.all.length === 1; i++) {
        mock.timers.tick(10_000);
        await settle();
      }
      assert.equal(FakeSocket.all.length, 2, 'a new stream was opened');
      assert.match(FakeSocket.all[1].url, /since=11&/);
      conn.stop();
    } finally {
      mock.timers.reset();
    }
  });
});
