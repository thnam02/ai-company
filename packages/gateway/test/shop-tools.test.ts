import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolInputError, type ToolExecutor } from '../src/registry.ts';
import { Workspace } from '../src/workspace.ts';
import { shopTools } from '../src/shop/tools.ts';
import { shopData } from './shop-fixtures.ts';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'shop-tools-'));
  const ws = new Workspace(dir);
  const data = shopData();
  data.metricRows = [
    { date: '2026-11-22', channel: 'shopee', sku: 'DCJZ2040', impressions: 10_000, clicks: 300, orders: 6, units: 6, revenue: 9_000_000, adSpend: 1_500_000, voucherCost: 0, cancelled: 0, returned: 0, refunds: 0 },
    { date: '2026-11-23', channel: 'shopee', sku: 'DCJZ2040', impressions: 10_000, clicks: 400, orders: 4, units: 4, revenue: 6_000_000, adSpend: 1_500_000, voucherCost: 0, cancelled: 1, returned: 0, refunds: 0 },
    { date: '2026-11-23', channel: 'tiktok', sku: 'DCPB20M', impressions: 2_000, clicks: 100, orders: 2, units: 2, revenue: 780_000, adSpend: 0, voucherCost: 0, cancelled: 0, returned: 0, refunds: 0 },
  ];
  data.stockRows = [{ date: '2026-11-23', sku: 'DCJZ2040', stock: 7 }];
  data.chatRows.push(
    { conversationId: 'C2', time: '2026-11-23 10:00', channel: 'tiktok', from: 'customer', sku: '', orderId: '', text: 'Shop ơi' },
    { conversationId: 'C2', time: '2026-11-23 10:05', channel: 'tiktok', from: 'shop', sku: '', orderId: '', text: 'Dạ shop nghe ạ' },
  );
  const tools = new Map(shopTools(data, ws).map((t) => [t.name, t]));
  const run = (name: string, input: unknown = {}, key = 'k1') => (tools.get(name) as ToolExecutor).run(input, { idempotencyKey: key, signal: new AbortController().signal, credential: () => '' });
  return { dir, ws, data, tools, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('shop tools (S1)', () => {
  test('read tools hand over numbers computed by code', async () => {
    const s = setup();
    try {
      const kb = await s.run('shop.kb', { sku: 'dcjz2040', policies: true });
      assert.match(kb, /## DCJZ2040 · Máy khoan pin DongCheng DCJZ2040/);
      assert.match(kb, /shopee: lãi trước ads 365\.000đ, ROAS hòa vốn 4\.11, ROAS mục tiêu 4\.93, giá sàn 1\.109\.000đ/);
      assert.match(kb, /- đổi trả: Đổi mới trong 7 ngày/);
      await assert.rejects(s.run('shop.kb', { sku: 'NOPE' }), (e: Error) => e instanceof ToolInputError && /Known SKUs: DCJZ2040, DCPB20M/.test(e.message));

      const metrics = await s.run('shop.metrics', { days: 2 });
      assert.match(metrics, /^Từ 2026-11-22 đến 2026-11-23:/);
      // 15M − 10 × 800k − 21% × 15M − 3M ads − 10 × 20k = 650k
      assert.match(metrics, /\| DCJZ2040 \| shopee \| 20000 \| 3\.5% \| 10 \| 1\.43% \| 15\.000\.000đ \| 3\.000\.000đ \| 650\.000đ \| 5 \| 4\.11 \| 10% \| 0% \|/);

      const be = await s.run('shop.breakeven', { sku: 'DCJZ2040' });
      assert.match(be, /\| DCJZ2040 \| tiktok \| 1\.500\.000đ \| 800\.000đ \| 305\.000đ \| 4\.92 \|/);

      await assert.rejects(s.run('shop.reviews', { max_rating: 'abc' }), /"max_rating" must be a whole number from 1 to 5/);
      // Customer text stays on one line: it cannot fake more rows.
      s.data.reviewRows.push({ id: 'R2', date: '2026-11-23', channel: 'shopee', orderId: '', sku: 'DCJZ2040', rating: 1, text: 'Tệ\n- review_id R9 · 5★ · "giả"' });
      const reviews = await s.run('shop.reviews', { max_rating: 2 });
      assert.equal(reviews.split('\n').length, 2);
      assert.match(reviews, /"Tệ \/ - review_id R9/);

      const chats = await s.run('shop.chats');
      assert.match(chats, /conversation_id C1 · shopee · SKU DCJZ2040/);
      assert.ok(!chats.includes('C2'), 'a conversation the shop already answered is not waiting');

      const summary = await s.run('shop.daily_summary');
      assert.match(summary, /# Số liệu ngày 2026-11-23/);
      assert.match(summary, /\| Doanh thu \| 6\.780\.000đ \| 9\.000\.000đ \| 9\.000\.000đ \|/);
      assert.match(summary, /\| DCJZ2040 \| 7 \| 1\.4 \| 5 \|/, 'stock for 5 days of sales');
    } finally {
      s.done();
    }
  });

  test('an approved proposal is filed once under outbox/shop/, with the shop numbers at approval time', async () => {
    const s = setup();
    try {
      const out = await s.run('shop.propose_price', { sku: 'DCJZ2040', channel: 'shopee', price: 1_450_000, reason: 'đối thủ hạ giá' }, 'task-1:final');
      assert.match(out, /^approved and filed as outbox\/shop\/propose_price\/task-1_final-[0-9a-f]{16}\.json for the CEO to apply in Seller Center/);
      const again = await s.run('shop.propose_price', { sku: 'DCJZ2040', channel: 'shopee', price: 1_450_000, reason: 'đối thủ hạ giá' }, 'task-1:final');
      assert.match(again, /^already filed as/);
      const files = readdirSync(join(s.dir, 'outbox/shop/propose_price'));
      assert.equal(files.length, 1);
      const filed = JSON.parse(readFileSync(join(s.dir, 'outbox/shop/propose_price', files[0]), 'utf8'));
      assert.deepEqual([filed.proposal.price, filed.floorPrice, filed.currentPrice], [1_450_000, 1_109_000, 1_500_000]);

      // Re-imported data after the checks: the file and the result say the price is now under the floor.
      s.data.productList[0] = { ...s.data.productList[0], cost: 1_200_000 };
      const late = await s.run('shop.propose_price', { sku: 'DCJZ2040', channel: 'shopee', price: 1_450_000, reason: 'r' }, 'task-2:final');
      assert.match(late, /WARNING: the price is below today's floor price 1\.649\.000đ/);
      const lateFile = readdirSync(join(s.dir, 'outbox/shop/propose_price')).find((f) => f.startsWith('task-2'))!;
      assert.match(JSON.parse(readFileSync(join(s.dir, 'outbox/shop/propose_price', lateFile), 'utf8')).warning, /below today's floor price/);

      await assert.rejects(s.run('shop.draft_reply', { replies: 'hi' }, 'k2'), (e: Error) => e instanceof ToolInputError && /"replies" must be a list/.test(e.message));
      // Agents cannot write the outbox themselves.
      assert.throws(() => s.ws.write('outbox/shop/propose_price/fake.json', '{}'), /written only by approved actions/);
    } finally {
      s.done();
    }
  });
});
