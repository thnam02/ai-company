import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SHOP_SETTINGS, type DailyMetric } from '../src/shop/data.ts';
import { summarize, unitEconomics } from '../src/shop/numbers.ts';
import { DRILL } from './shop-fixtures.ts';


const day = (over: Partial<DailyMetric>): DailyMetric => ({
  date: '2026-11-23', channel: 'shopee', sku: 'DCJZ2040', impressions: 0, clicks: 0, orders: 0, units: 0, revenue: 0,
  adSpend: 0, voucherCost: 0, cancelled: 0, returned: 0, refunds: 0, ...over,
});

describe('shop numbers (S1): computed by code, never by a model', () => {
  test('unit economics follow the supplied formulas', () => {
    const u = unitEconomics(DRILL, 'shopee', DEFAULT_SHOP_SETTINGS);
    // 1,500,000 − 800,000 − 21% × 1,500,000 − 20,000 = 365,000
    assert.equal(u.profitBeforeAds, 365_000);
    assert.equal(u.breakevenRoas, 4.11); // 1,500,000 / 365,000, rounded to 2 places
    assert.equal(u.targetRoas, 4.93); // × 1.2
    // (800,000 + 20,000) / (1 − 21% − 5%) = 1,108,108.1 → rounded up to the next 1,000
    assert.equal(u.floorPrice, 1_109_000);
    assert.equal(u.noAds, false);

    // A price that leaves nothing before ads: no break-even ROAS, do not run ads.
    const thin = unitEconomics({ ...DRILL, price: 1_000_000 }, 'tiktok', DEFAULT_SHOP_SETTINGS);
    assert.equal(thin.profitBeforeAds, -70_000);
    assert.equal(thin.breakevenRoas, null);
    assert.equal(thin.targetRoas, null);
    assert.equal(thin.noAds, true);
  });

  test('a period sums up per SKU and channel: real profit, real ROAS, rates', () => {
    const rows = [
      day({ date: '2026-11-22', impressions: 10_000, clicks: 300, orders: 6, units: 6, revenue: 9_000_000, adSpend: 1_500_000, voucherCost: 100_000, cancelled: 1, returned: 0 }),
      day({ date: '2026-11-23', impressions: 10_000, clicks: 400, orders: 4, units: 4, revenue: 6_000_000, adSpend: 1_500_000, returned: 1, refunds: 1_500_000 }),
    ];
    const [s] = summarize(rows, new Map([[DRILL.sku, DRILL]]), DEFAULT_SHOP_SETTINGS);
    assert.equal(s.sku, 'DCJZ2040');
    assert.equal(s.channel, 'shopee');
    assert.equal(s.ctr, 0.035);
    assert.equal(s.cvr, 0.0143);
    assert.equal(s.revenue, 15_000_000);
    // 15,000,000 − 10 × 800,000 − 21% × 15,000,000 − 3,000,000 ads − 100,000 vouchers − 1,500,000 refunds − 10 × 20,000 packing
    assert.equal(s.profit, -950_000);
    assert.equal(s.roas, 5);
    assert.equal(s.breakevenRoas, 4.11);
    assert.equal(s.cancelRate, 0.1);
    assert.equal(s.returnRate, 0.1);
    assert.equal(s.unknownProduct, false);

    // A SKU missing from the KB is still summed, but its profit is unknown, not guessed.
    const [u] = summarize([day({ sku: 'NEW1', revenue: 100, units: 1, orders: 1 })], new Map(), DEFAULT_SHOP_SETTINGS);
    assert.equal(u.profit, null);
    assert.equal(u.unknownProduct, true);
    assert.equal(u.roas, null, 'no ad spend: no ROAS');
  });
});
