import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowEngine } from '@ai-company/core';
import { MemoryShopData, type ShopData } from '@ai-company/gateway';
import { createCompanyServer } from '../src/app.ts';
import { bootstrapAgents, buildPolicy, parseCompanyConfig } from '../src/company.ts';
import { MemoryDurableEventStore } from '../src/durable-store.ts';
import { must } from './helpers.ts';

const CONFIG = parseCompanyConfig({
  tools: [
    { name: 'shop.kb', tier: 0 },
    { name: 'shop.propose_listing', tier: 3 },
  ],
  agents: [
    { id: 'lan', name: 'Lan', kind: 'orchestrator', role: 'shop-coordinator', model: 'ollama:qwen3:8b', tools: [] },
    { id: 'mai', name: 'Mai', kind: 'worker', role: 'listing-growth', model: 'ollama:qwen3:8b', tools: ['shop.kb', 'shop.propose_listing'] },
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

  test('a clean listing passes; without shop data the shop rules do not run', async () => {
    const [passed] = await submitListing(true, 'Máy khoan pin DongCheng DCJZ2040 20V 45Nm đầu 13mm');
    assert.equal(passed.type, 'checks.passed');
    assert.ok(((passed.data as any).results as { name: string }[]).some((r) => r.name === 'shop.specs'));

    const [noShop] = await submitListing(false, 'Máy khoan DongCheng DCJZ2040 60Nm mạnh như Makita');
    assert.equal(noShop.type, 'checks.passed');
  });
});
