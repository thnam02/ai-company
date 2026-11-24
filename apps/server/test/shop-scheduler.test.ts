import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowEngine } from '@ai-company/core';
import { MemoryShopData, type DailyMetric, type Product } from '@ai-company/gateway';
import { parseShopConfig, type ShopConfig } from '../src/shop/config.ts';
import { dueSchedules, localTime, monitorAlerts, startShopTimer } from '../src/shop/scheduler.ts';
import { buildPolicy } from '../src/company.ts';
import { TEST_CONFIG } from './helpers.ts';

/** Sample data for tests only: not real DongCheng specs or prices. */
const DRILL: Product = {
  sku: 'DCJZ2040', name: 'Máy khoan pin DongCheng DCJZ2040', kind: 'máy', specs: '20V; 45Nm', compatible: [], compatibleBrands: [],
  warrantyMonths: 6, inBox: 'máy, 2 pin, sạc', cost: 800_000, price: 1_500_000, otherCosts: 20_000, bandMin: 1_400_000, bandMax: 1_600_000,
};

const CONFIG = parseShopConfig({
  schedules: [
    { id: 'daily-report', at: '08:00', goal: 'Báo cáo số liệu ngày hôm qua cho CEO.', budgetTokens: 60_000 },
    { id: 'weekly-review', at: '09:00', days: ['mon'], goal: 'Tổng kết tuần.', budgetTokens: 80_000 },
  ],
})!;

// 2026-11-24 is a Tuesday; Asia/Ho_Chi_Minh is UTC+7.
const at = (utc: string) => new Date(`2026-11-24T${utc}:00Z`);

/** Eight days of a SKU whose ROAS (3) is under break-even (4.11), whose CTR halves on the last day, with 2 of 14 orders cancelled or returned. */
function troubledShop(): MemoryShopData {
  const d = new MemoryShopData();
  d.productList = [DRILL];
  const row = (date: string, over: Partial<DailyMetric> = {}): DailyMetric => ({
    date, channel: 'shopee', sku: 'DCJZ2040', impressions: 10_000, clicks: 400, orders: 2, units: 2, revenue: 3_000_000, adSpend: 1_000_000, voucherCost: 0, cancelled: 0, returned: 0, refunds: 0, ...over,
  });
  d.metricRows = ['16', '17', '18', '19', '20', '21', '22'].map((day) => row(`2026-11-${day}`));
  d.metricRows.push(row('2026-11-23', { clicks: 200, cancelled: 1, returned: 1 }));
  d.stockRows = [{ date: '2026-11-23', sku: 'DCJZ2040', stock: 5 }];
  d.reviewRows = [
    { id: 'R1', date: '2026-11-23', channel: 'tiktok', orderId: 'O1', sku: 'DCJZ2040', rating: 2, text: 'Pin yếu' },
    { id: 'R2', date: '2026-11-23', channel: 'tiktok', orderId: 'O2', sku: 'DCJZ2040', rating: 5, text: 'Tốt' },
    { id: 'R3', date: '2026-11-01', channel: 'shopee', orderId: 'O3', sku: 'DCJZ2040', rating: 1, text: 'Cũ' },
  ];
  const seller = (date: string, competitor: string, price: number, suspect = false) => ({ date, sku: 'DCJZ2040', competitor, title: 't', price, rating: null, sold: null, suspect });
  d.competitorRows = [seller('2026-11-20', 'Shop X', 1_500_000), seller('2026-11-23', 'Shop X', 1_300_000), seller('2026-11-22', 'Y', 1_500_000), seller('2026-11-23', 'Y', 600_000, true)];
  return d;
}

function company(config: ShopConfig = CONFIG, data = troubledShop()) {
  const engine = new WorkflowEngine({ policy: buildPolicy(TEST_CONFIG), limits: TEST_CONFIG.limits });
  let clock = at('01:00');
  const logs: string[] = [];
  const timer = startShopTimer({ run: async (fn) => fn(), engine, data, config, log: (m) => logs.push(m), now: () => clock, intervalMs: 3_600_000 });
  return { engine, data, logs, timer, setClock: (d: Date) => (clock = d), tags: () => engine.listGoals().map((g) => g.text.split('\n').at(-1)) };
}

describe('shop schedules and monitors (S1)', () => {
  test('a schedule is due from its local time on its days', () => {
    assert.deepEqual(localTime(at('00:30'), 'Asia/Ho_Chi_Minh'), { date: '2026-11-24', time: '07:30', weekday: 2 });
    assert.deepEqual(dueSchedules(CONFIG, at('00:30')), [], '07:30 local: not yet');
    assert.deepEqual(dueSchedules(CONFIG, at('01:00')).map((r) => [r.rule, r.date, r.budgetTokens]), [['daily-report', '2026-11-24', 60_000]], 'the weekly one runs on Mondays');
    // 23:30 UTC on the 24th is already the 25th in Vietnam.
    assert.deepEqual(localTime(new Date('2026-11-24T23:30:00Z'), 'Asia/Ho_Chi_Minh'), { date: '2026-11-25', time: '06:30', weekday: 3 });
  });

  test('every monitor rule fires on numbers computed by code, and none on stale or suspect data', () => {
    const alerts = monitorAlerts(troubledShop(), CONFIG.monitors, '2026-11-24');
    assert.deepEqual(alerts.map((a) => [a.rule, a.subject, a.date]), [
      ['roas_low', 'DCJZ2040/shopee', '2026-11-23'],
      ['ctr_drop', 'DCJZ2040/shopee', '2026-11-23'],
      ['bad_orders', 'DCJZ2040/shopee', '2026-11-23'],
      ['low_stock', 'DCJZ2040', '2026-11-23'],
      ['bad_review', 'R1', '2026-11-23'],
      ['competitor_drop', 'DCJZ2040/Shop X', '2026-11-23'],
    ]);
    const text = Object.fromEntries(alerts.map((a) => [a.rule, a.text]));
    assert.match(text.roas_low, /dưới mức hòa vốn 4\.11 trong 3 ngày liền \(2026-11-21: 3; 2026-11-22: 3; 2026-11-23: 3\)/);
    assert.match(text.ctr_drop, /CTR của DCJZ2040 trên shopee ngày 2026-11-23 là 2%, giảm 50% so với 7 ngày trước \(4%\)/);
    assert.match(text.bad_orders, /14\.3% \(1 hủy, 1 hoàn trên 14 đơn\)/);
    assert.match(text.low_stock, /còn 5 sản phẩm, chỉ đủ bán khoảng 2\.5 ngày/);
    assert.match(text.competitor_drop, /"Shop X" hạ giá DCJZ2040 từ 1\.500\.000đ \(2026-11-20\) xuống 1\.300\.000đ \(2026-11-23\), giảm 13\.3%/);

    assert.deepEqual(monitorAlerts(troubledShop(), CONFIG.monitors, '2026-12-10'), [], 'data older than 3 days raises nothing');
    assert.deepEqual(monitorAlerts(troubledShop(), { ...CONFIG.monitors, enabled: false }, '2026-11-24'), []);
  });

  test('the timer opens each goal once; the log, not memory, says what was opened', async () => {
    const c = company();
    const first = await c.timer.tick();
    assert.equal(first.length, 6, 'the daily report and 5 alerts (maxOpen)');
    assert.equal(c.tags()[0], '[shop-schedule daily-report 2026-11-24]');
    assert.ok(c.tags().includes('[shop-alert ctr_drop DCJZ2040/shopee 2026-11-23]'));
    assert.match(c.logs.at(-1)!, /1 alert\(s\) wait until fewer than 5 alert goals are unfinished/);
    assert.equal(c.engine.listGoals()[0].budgetTokens, 60_000);

    // Another timer on the same log (a restart) opens nothing new.
    c.timer.stop();
    const again = startShopTimer({ run: async (fn) => fn(), engine: c.engine, data: c.data, config: CONFIG, now: () => at('02:00') });
    assert.deepEqual(await again.tick(), []);
    again.stop();
  });

  test('alerts wait while the same subject is unfinished; the kill switch holds every new goal', async () => {
    const c = company({ ...CONFIG, monitors: { ...CONFIG.monitors, maxOpen: 10 } });
    await c.timer.tick();
    assert.equal(c.engine.listGoals().length, 7);
    // New data the next day: the same problems, but their goals are still open.
    c.data.metricRows.push({ ...c.data.metricRows.at(-1)!, date: '2026-11-24' });
    c.setClock(new Date('2026-11-25T01:00:00Z'));
    c.engine.pauseCompany('CEO stopped all work');
    assert.deepEqual(await c.timer.tick(), [], 'paused: nothing opens');
    c.engine.resumeCompany();
    const opened = await c.timer.tick();
    assert.deepEqual(opened.map((g) => g.text.split('\n').at(-1)), ['[shop-schedule daily-report 2026-11-25]'], 'only the new day’s report; the alerts are still being worked on');
    c.timer.stop();
  });
});
