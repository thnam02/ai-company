import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkflowEngine } from '@ai-company/core';
import { ToolRegistry } from '@ai-company/gateway';
import { bootstrapAgents, buildPolicy, checkExecutors, loadCompanyConfig, parseCompanyConfig } from '../src/company.ts';
import { DEFAULT_COMPANY_CONFIG, configFromEnv } from '../src/boot.ts';
import { MemoryDurableEventStore } from '../src/durable-store.ts';
import { TEST_CONFIG, must } from './helpers.ts';

const base = () => structuredClone(TEST_CONFIG) as any;

describe('company config: automated checks', () => {
  test('defaults apply when absent; fields are checked', () => {
    assert.deepEqual(parseCompanyConfig(base()).checks.email.allowedRecipients, []);
    const ok = parseCompanyConfig({ ...base(), checks: { content: { minWords: 10 }, email: { allowedRecipients: ['@example.com', 'ceo@acme.test'] } } }).checks;
    assert.deepEqual([ok.content.minWords, ok.content.maxWords, ok.email.allowedRecipients], [10, 5_000, ['@example.com', 'ceo@acme.test']]);
    for (const [checks, error] of [
      [[], /"checks" must be an object/],
      [{ code: {} }, /unknown checks section "code"/],
      [{ content: { minWords: 1.5 } }, /checks\.content\.minWords must be a whole number/],
      [{ content: { minWords: 100, maxWords: 10 } }, /minWords is above maxWords/],
      [{ content: { words: 3 } }, /unknown checks\.content field "words"/],
      [{ email: { allowedRecipients: ['example.com'] } }, /allowedRecipients/],
      [{ email: { allowedRecipients: 'x@y.z' } }, /allowedRecipients/],
      [{ email: { maxBodyWords: 0 } }, /maxBodyWords/],
      [{ email: { cc: [] } }, /unknown checks\.email field "cc"/],
      [{ content: null }, /checks\.content must be an object/],
    ] as const) {
      assert.throws(() => parseCompanyConfig({ ...base(), checks }), error, JSON.stringify(checks));
    }
  });
});

describe('company config', () => {
  test('the shipped config is valid and every tool has a tier', () => {
    const config = loadCompanyConfig(DEFAULT_COMPANY_CONFIG);
    assert.ok(config.agents.some((a) => a.kind === 'orchestrator'));
    assert.ok(config.agents.some((a) => a.kind === 'reviewer'));
    assert.ok(config.tools.find((t) => t.name === 'email.send')!.tier === 3);
  });

  test('rejects unsafe or malformed config', () => {
    const cases: [string, (c: any) => void, RegExp][] = [
      ['tools on a reviewer', (c) => (c.agents[3].tools = ['repo.read']), /only workers get tools/],
      ['bad tier', (c) => (c.tools[0].tier = 4), /tier of 0, 1, 2 or 3/],
      ['unknown limit', (c) => (c.limits = { maxFun: 1 }), /unknown limit/],
      ['non-positive limit', (c) => (c.limits = { maxSteps: 0 }), /positive number/],
      ['auto-approving a tier-3 tool', (c) => (c.autoApproveTier2 = ['email.send']), /known tier-2 tool/],
      ['duplicate agent', (c) => c.agents.push(c.agents[0]), /duplicate agent/],
      ['unknown kind', (c) => (c.agents[0].kind = 'ceo'), /unknown kind/],
      ['agent with an unknown tool', (c) => c.agents[1].tools.push('laser'), /unknown tools: laser/],
      ['a typo in a tool field', (c) => (c.tools[0].timeout = 5), /unknown field "timeout"/],
      ['a timeout too short', (c) => (c.tools[0].timeoutMs = 10), /timeoutMs is out of range/],
      ['too many attempts', (c) => (c.tools[0].maxAttempts = 50), /maxAttempts is out of range/],
      ['a fractional rate', (c) => (c.tools[0].ratePerMinute = 1.5), /ratePerMinute is out of range/],
      ['a call that can outlast the stuck timer', (c) => Object.assign(c.tools[0], { timeoutMs: 120_000, maxAttempts: 3 }), /must be under the stuckAfterMs limit/],
      ['backoff pushes a call past the stuck timer', (c) => Object.assign(c.tools[0], { timeoutMs: 29_000, maxAttempts: 10 }), /up to 3\d\d\d\d\d ms/],
      ['rate-limit waits push a call past the stuck timer', (c) => Object.assign(c.tools[0], { timeoutMs: 50_000, maxAttempts: 3, ratePerMinute: 5 }), /stuckAfterMs/],
    ];
    for (const [name, mutate, error] of cases) {
      const c = base();
      mutate(c);
      assert.throws(() => parseCompanyConfig(c), error, name);
    }
  });

  test('per-tool gateway limits come from the config and stay out of the policy', () => {
    const c = base();
    Object.assign(c.tools[0], { timeoutMs: 5_000, ratePerMinute: 30 });
    const config = parseCompanyConfig(c);
    assert.deepEqual(config.toolSettings, { [c.tools[0].name]: { timeoutMs: 5_000, ratePerMinute: 30 } });
    assert.deepEqual(buildPolicy(config).listTools()[0], { name: c.tools[0].name, tier: c.tools[0].tier });
  });

  test('an auto-approved tool must dedupe by key, since a redone turn uses new keys', () => {
    const c = base();
    const config = parseCompanyConfig(c);
    const tier2 = config.autoApproveTier2[0];
    assert.ok(tier2, 'the test config auto-approves a tier-2 tool');
    const executor = (dedupesByKey: boolean) => new ToolRegistry([{ name: tier2, description: '', parameters: {}, dedupesByKey, run: async () => '' }]);
    assert.throws(() => checkExecutors(config, executor(false)), /cannot detect a repeated call/);
    assert.doesNotThrow(() => checkExecutors(config, executor(true)));
    assert.doesNotThrow(() => checkExecutors(config, new ToolRegistry()), 'no executor yet: nothing can run');
  });

  test('bootstrap registers new agents and applies config changes through the engine', () => {
    const store = new MemoryDurableEventStore();
    const engine = new WorkflowEngine({ policy: buildPolicy(TEST_CONFIG), store });
    assert.deepEqual(must(bootstrapAgents(engine, TEST_CONFIG)).registered, ['ava', 'kai', 'omar', 'rex']);
    assert.equal(store.all().filter((e) => e.type === 'agent.registered').length, 4);
    assert.deepEqual(must(bootstrapAgents(engine, TEST_CONFIG)), { registered: [], updated: [], retired: [] }, 'unchanged config emits nothing');

    // The CEO revokes staging.deploy from Kai in the config file.
    const changed = base();
    changed.agents[1].tools = ['repo.read', 'github.create_branch'];
    assert.deepEqual(must(bootstrapAgents(engine, parseCompanyConfig(changed))), { registered: [], updated: ['kai'], retired: [] });
    assert.deepEqual(engine.getAgent('kai')!.tools, ['repo.read', 'github.create_branch']);
    assert.equal(store.all().at(-1)!.type, 'agent.updated');
  });

  test('an agent removed from the config loses its tools and is paused', () => {
    const store = new MemoryDurableEventStore();
    const engine = new WorkflowEngine({ policy: buildPolicy(TEST_CONFIG), store });
    must(bootstrapAgents(engine, TEST_CONFIG));
    const without = base();
    without.agents = without.agents.filter((a: any) => a.id !== 'kai');
    const config = parseCompanyConfig(without);
    assert.deepEqual(must(bootstrapAgents(engine, config)), { registered: [], updated: [], retired: ['kai'] });
    const kai = engine.getAgent('kai')!;
    assert.deepEqual(kai.tools, []);
    assert.equal(kai.paused, true);
    // Idempotent: the next boot with the same config changes nothing.
    const size = store.size;
    assert.deepEqual(must(bootstrapAgents(engine, config)), { registered: [], updated: [], retired: [] });
    assert.equal(store.size, size);
  });

  test('bootstrap fails closed when config changes an agent kind', () => {
    const engine = new WorkflowEngine({ policy: buildPolicy(TEST_CONFIG), store: new MemoryDurableEventStore() });
    must(bootstrapAgents(engine, TEST_CONFIG));
    const changed = base();
    changed.agents[3] = { ...changed.agents[3], kind: 'worker', tools: ['repo.read'] };
    const r = bootstrapAgents(engine, parseCompanyConfig(changed));
    assert.equal(r.ok, false);
    assert.match((r as any).error, /Kinds cannot change/);
  });

  test('env config needs a long CEO token, binds to localhost, defaults to a local SQLite file', () => {
    const CEO_TOKEN = 'x'.repeat(16);
    assert.throws(() => configFromEnv({}), /CEO_TOKEN is required/);
    assert.throws(() => configFromEnv({ CEO_TOKEN: 'short' }), /at least 16/);
    const local = configFromEnv({ CEO_TOKEN });
    // Anchored to the repo, not the working directory, so every way of starting the server finds the same log.
    assert.deepEqual(local.store, { kind: 'sqlite', path: fileURLToPath(new URL('../../../data/company.db', import.meta.url)) });
    assert.deepEqual(configFromEnv({ CEO_TOKEN, DATA_DIR: 'elsewhere' }).store, { kind: 'sqlite', path: resolve('elsewhere', 'company.db') });
    assert.equal(local.host, '127.0.0.1');
    assert.equal(local.port, 4100);
    assert.deepEqual(configFromEnv({ CEO_TOKEN, DATA_DIR: '/srv/acme' }).store, { kind: 'sqlite', path: '/srv/acme/company.db' });
    // DATABASE_URL switches to Postgres.
    assert.deepEqual(configFromEnv({ CEO_TOKEN, DATABASE_URL: 'postgres://x', DB_SCHEMA: 'acme' }).store, { kind: 'postgres', databaseUrl: 'postgres://x', schema: 'acme' });
    assert.deepEqual(configFromEnv({ CEO_TOKEN, DATABASE_URL: 'postgres://x' }).store, { kind: 'postgres', databaseUrl: 'postgres://x', schema: 'public' });
  });
});

describe('company config: the shop section (ADR 0006)', () => {
  const shopTools = [
    { name: 'shop.kb', tier: 0 },
    { name: 'shop.propose_price', tier: 3 },
  ];
  test('defaults apply; settings, schedules and monitors are checked', () => {
    assert.equal(parseCompanyConfig(base()).shop, null, 'no shop section: no shop');
    const shop = parseCompanyConfig({ ...base(), tools: [...base().tools, ...shopTools], shop: { settings: { fees: { tiktok: 0.3 } }, schedules: [{ id: 'daily-report', at: '08:00', days: ['mon', 'fri'], goal: 'Báo cáo', budgetTokens: 50_000 }], monitors: { ctrDrop: 0.4 } } }).shop!;
    assert.deepEqual([shop.timezone, shop.settings.fees, shop.settings.minMargin], ['Asia/Ho_Chi_Minh', { shopee: 0.21, tiktok: 0.3 }, 0.05]);
    assert.deepEqual(shop.schedules[0].days, [1, 5]);
    assert.deepEqual([shop.monitors.ctrDrop, shop.monitors.stockDays, shop.monitors.enabled], [0.4, 7, true]);
    assert.equal(parseCompanyConfig({ ...base(), shop: { monitors: false } }).shop!.monitors.enabled, false);
    for (const [shop, error] of [
      [[], /"shop" must be an object/],
      [{ owner: 'x' }, /unknown shop field "owner"/],
      [{ timezone: 'Mars/Base' }, /not a known time zone/],
      [{ settings: { fees: { lazada: 0.1 } } }, /unknown shop\.settings\.fees field "lazada"/],
      [{ settings: { fees: { shopee: 21 } } }, /fees\.shopee must be a share/],
      [{ settings: { fees: { shopee: 0.6 }, minMargin: 0.4 } }, /a fee plus minMargin must stay under 1/],
      [{ settings: { otherBrands: ['Makita', ''] } }, /otherBrands must be a list of words/],
      [{ schedules: [{ id: 'Daily Report', at: '08:00', goal: 'x', budgetTokens: 5_000 }] }, /lowercase letters/],
      [{ schedules: [{ id: 'a', at: '8:00', goal: 'x', budgetTokens: 5_000 }] }, /"at" must be "HH:MM"/],
      [{ schedules: [{ id: 'a', at: '08:00', days: ['monday'], goal: 'x', budgetTokens: 5_000 }] }, /"days" must list days/],
      [{ schedules: [{ id: 'a', at: '08:00', goal: 'x', budgetTokens: 5_000 }, { id: 'a', at: '09:00', goal: 'y', budgetTokens: 5_000 }] }, /duplicate shop schedule id "a"/],
      [{ monitors: { ctrDrop: 3 } }, /shop\.monitors\.ctrDrop is out of range/],
      [{ monitors: { alarms: 1 } }, /unknown shop\.monitors field "alarms"/],
    ] as const) {
      assert.throws(() => parseCompanyConfig({ ...base(), shop }), error as RegExp, JSON.stringify(shop));
    }
  });

  test('shop tools need a shop section, and a shop proposal is always tier 3', () => {
    assert.throws(() => parseCompanyConfig({ ...base(), tools: [...base().tools, ...shopTools] }), /tool "shop\.kb" needs a "shop" section/);
    assert.throws(() => parseCompanyConfig({ ...base(), tools: [...base().tools, { name: 'shop.draft_reply', tier: 2 }], shop: {} }), /"shop\.draft_reply" is a shop proposal: its tier must be 3/);
  });

  test('the shop team config loads: six agents, every role has notes, proposals are tier 3', () => {
    const c = loadCompanyConfig(fileURLToPath(new URL('../config/shop-team.json', import.meta.url)));
    assert.deepEqual(c.agents.map((a) => [a.id, a.kind]), [['minh', 'orchestrator'], ['an', 'worker'], ['bao', 'worker'], ['chi', 'worker'], ['dung', 'worker'], ['lam', 'reviewer']]);
    for (const a of c.agents) assert.ok(c.roleNotes[a.role], `notes for ${a.role}`);
    assert.deepEqual(c.tools.filter((t) => t.name.startsWith('shop.propose') || t.name === 'shop.draft_reply').map((t) => t.tier), [3, 3, 3, 3, 3]);
    assert.equal(c.shop!.timezone, 'Asia/Ho_Chi_Minh');
  });
});
