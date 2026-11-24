import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowEngine } from '@ai-company/core';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryShopData, ToolRegistry, Workspace, shopTools, type ShopData } from '@ai-company/gateway';
import { createCompanyServer } from '../src/app.ts';
import { bootstrapAgents, buildPolicy, parseCompanyConfig } from '../src/company.ts';
import { MemoryDurableEventStore } from '../src/durable-store.ts';
import { must } from './helpers.ts';

const CONFIG = parseCompanyConfig({
  tools: [
    { name: 'shop.kb', tier: 0 },
    { name: 'shop.propose_listing', tier: 3 },
    { name: 'shop.propose_price', tier: 3 },
  ],
  agents: [
    { id: 'lan', name: 'Lan', kind: 'orchestrator', role: 'shop-coordinator', model: 'ollama:qwen3:8b', tools: [] },
    { id: 'mai', name: 'Mai', kind: 'worker', role: 'listing-growth', model: 'ollama:qwen3:8b', tools: ['shop.kb', 'shop.propose_listing', 'shop.propose_price'] },
    { id: 'rex', name: 'Rex', kind: 'reviewer', role: 'reviewer', model: 'ollama:qwen3:8b', tools: [] },
  ],
  shop: {},
});

/** Sample data for tests only: not real DongCheng specs or prices. */
function shop(): ShopData {
  const d = new MemoryShopData();
  d.productList = [
    {
      sku: 'DCJZ2040', name: 'Máy khoan pin DongCheng DCJZ2040', kind: 'máy', specs: '20V; 45Nm; đầu kẹp 13mm', compatible: [], compatibleBrands: [],
      warrantyMonths: 6, inBox: 'máy, 2 pin, sạc', cost: 800_000, price: 1_500_000, otherCosts: 20_000, bandMin: 1_400_000, bandMax: 1_600_000,
    },
  ];
  return d;
}

async function submitListing(withShop: boolean, title: string) {
  const store = new MemoryDurableEventStore();
  const engine = new WorkflowEngine({ policy: buildPolicy(CONFIG), store, limits: CONFIG.limits, strictReview: true });
  must(bootstrapAgents(engine, CONFIG));
  const server = createCompanyServer({ engine, store, ceoToken: 'shop-checks-token-0123456789', ...(withShop ? { shop: shop() } : {}), log: () => {} });
  try {
    const goal = must(engine.createGoal('Tối ưu tiêu đề DCJZ2040', 50_000));
    const criteria = ['Tiêu đề chỉ dùng thông số trong KB'];
    const [task] = must(
      engine.submitPlan(goal.id, 'lan', [
        { key: 'title', title: 'Viết lại tiêu đề', acceptanceCriteria: criteria, ownerId: 'mai', requiredTools: ['shop.propose_listing'], finalAction: { tool: 'shop.propose_listing' }, dependsOn: [], costEstimateTokens: 10_000 },
      ]),
    );
    must(engine.start(task.id, 'mai'));
    must(
      engine.submitForReview(task.id, 'mai', {
        summary: 'Tiêu đề mới',
        selfCheck: criteria.map((criterion) => ({ criterion, met: true })),
        finalAction: { tool: 'shop.propose_listing', input: { sku: 'DCJZ2040', channel: 'shopee', title, reason: 'CTR thấp' }, idempotencyKey: `${task.id}:final` },
      }),
    );
    await server.runPendingChecks();
    return store.all().filter((e) => e.taskId === task.id && e.type.startsWith('checks.'));
  } finally {
    await server.close();
  }
}

describe('shop checks in gate 3 (S1)', () => {
  test('a listing that names another brand or a spec the KB lacks fails its checks before any reviewer sees it', async () => {
    const [failed] = await submitListing(true, 'Máy khoan DongCheng DCJZ2040 60Nm mạnh như Makita');
    assert.equal(failed.type, 'checks.failed');
    const results = (failed.data as any).results as { name: string; ok: boolean; detail: string }[];
    assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.name), ['shop.brands', 'shop.specs']);
  });

  test('a clean listing passes; without shop data a shop proposal fails closed', async () => {
    const [passed] = await submitListing(true, 'Máy khoan pin DongCheng DCJZ2040 20V 45Nm đầu 13mm');
    assert.equal(passed.type, 'checks.passed');
    assert.ok(((passed.data as any).results as { name: string }[]).some((r) => r.name === 'shop.specs'));

    // The shop section was removed while a proposal waited for its checks.
    const [noShop] = await submitListing(false, 'Máy khoan pin DongCheng DCJZ2040 20V 45Nm đầu 13mm');
    assert.equal(noShop.type, 'checks.failed');
    assert.deepEqual(((noShop.data as any).results as { name: string; ok: boolean }[]).filter((r) => !r.ok).map((r) => r.name), ['shop.data']);
  });

  test('a price proposal end to end: refused during work, checked, reviewed, approved by the CEO, filed once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-e2e-'));
    const store = new MemoryDurableEventStore();
    const engine = new WorkflowEngine({ policy: buildPolicy(CONFIG), store, limits: CONFIG.limits, strictReview: true });
    must(bootstrapAgents(engine, CONFIG));
    const data = shop();
    const workspace = new Workspace(join(dir, 'ws'));
    const token = 'shop-e2e-token-0123456789';
    const server = createCompanyServer({ engine, store, ceoToken: token, shop: data, workspace, tools: new ToolRegistry(shopTools(data, workspace)), log: () => {} });
    await new Promise<void>((resolve) => server.http.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.http.address() as AddressInfo).port}`;
    try {
      const criteria = ['Giá không dưới giá sàn, lý do có số liệu'];
      const goal = must(engine.createGoal('Đối thủ hạ giá DCJZ2040', 50_000));
      const [task] = must(engine.submitPlan(goal.id, 'lan', [{ key: 'gia', title: 'Đề xuất giá', acceptanceCriteria: criteria, ownerId: 'mai', requiredTools: ['shop.propose_price'], finalAction: { tool: 'shop.propose_price' }, dependsOn: [], costEstimateTokens: 10_000 }]));
      must(engine.start(task.id, 'mai'));
      const input = { sku: 'DCJZ2040', channel: 'shopee', price: 1_450_000, reason: 'đối thủ hạ giá 13%' };
      // Tier 3 never runs during work.
      const during = await server.agentPort.callTool(task.id, 'mai', 'shop.propose_price', input);
      assert.equal(during.ok, false);
      assert.equal(existsIn(dir), 0);

      must(await server.agentPort.submitForReview(task.id, 'mai', { summary: 'Giá mới', selfCheck: criteria.map((criterion) => ({ criterion, met: true })), finalAction: { tool: 'shop.propose_price', input, idempotencyKey: `${task.id}:final` } }));
      await server.runPendingChecks();
      assert.equal(engine.getTask(task.id)!.checkResults!.every((r) => r.ok), true);
      must(await server.agentPort.recordReview(task.id, 'rex', { passed: true, score: 1, feedback: '', rubric: criteria.map((criterion) => ({ criterion, met: true })) }));
      assert.equal(engine.getTask(task.id)!.state, 'awaiting_approval');
      assert.equal(existsIn(dir), 0, 'nothing is filed before the CEO approves');

      const res = await fetch(`${url}/tasks/${task.id}/approval`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ approved: true }) });
      assert.equal(res.status, 200);
      const deadline = Date.now() + 5_000;
      while (!engine.getTask(task.id)!.actionResult && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.equal(engine.getTask(task.id)!.actionResult!.ok, true);
      assert.equal(existsIn(dir), 1);
      const [file] = readdirSync(join(dir, 'ws/outbox/shop/propose_price'));
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'ws/outbox/shop/propose_price', file), 'utf8')).proposal, input);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function existsIn(dir: string): number {
  try {
    return readdirSync(join(dir, 'ws/outbox/shop/propose_price')).length;
  } catch {
    return 0;
  }
}
