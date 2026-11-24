import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseImport, type ImportKind } from '../src/shop/import.ts';
import { ShopStore } from '../src/shop/store.ts';

function withStore(fn: (store: ShopStore, path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'shop-store-'));
  const path = join(dir, 'shop.db');
  const store = ShopStore.open(path);
  try {
    fn(store, path);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function load(store: ShopStore, kind: ImportKind, csv: string) {
  const r = parseImport(kind, csv);
  assert.ok(r.ok, JSON.stringify(r));
  return store.apply(kind, r.rows as any);
}

describe('shop store (S1)', () => {
  test('the KB is replaced by each import; metrics merge by date, channel and SKU; the version counts imports', () => {
    withStore((store, path) => {
      assert.equal(store.dataVersion(), 0);
      load(store, 'products', 'sku,name,cost,price\nA1,Old,1,2\nB2,Bee,1,2\n');
      load(store, 'products', 'sku,name,cost,price\nA1,New,100,200\n');
      assert.deepEqual(store.products().map((p) => [p.sku, p.name]), [['A1', 'New']]);
      assert.equal(store.product('a1')?.name, 'New', 'SKUs match without case');

      load(store, 'metrics', 'date,channel,sku,impressions\n2026-11-22,shopee,A1,10\n2026-11-23,shopee,A1,20\n');
      load(store, 'metrics', 'date,channel,sku,impressions\n2026-11-23,shopee,A1,25\n2026-11-23,tiktok,A1,5\n');
      assert.deepEqual(store.metrics({ from: '2026-11-23', to: '2026-11-23' }).map((m) => [m.channel, m.impressions]), [['shopee', 25], ['tiktok', 5]]);
      assert.equal(store.lastMetricsDate(), '2026-11-23');
      assert.equal(store.dataVersion(), 4);

      // A second process (the import script) sees the same data.
      const other = ShopStore.open(path);
      try {
        assert.equal(other.product('A1')?.price, 200);
      } finally {
        other.close();
      }
    });
  });

  test('competitor rows that jump are marked suspect', () => {
    withStore((store) => {
      load(store, 'competitors', 'date,sku,competitor,price,sold\n2026-11-21,A1,X,1000000,10\n2026-11-22,A1,X,400000,12\n2026-11-23,A1,X,950000,200\n2026-11-23,A1,Y,900000,\n');
      assert.deepEqual(store.competitors({ sku: 'A1' }).map((c) => [c.date, c.competitor, c.suspect]), [
        ['2026-11-21', 'X', false],
        ['2026-11-22', 'X', true], // price cut over 50%
        ['2026-11-23', 'X', true], // sold 12 → 200
        ['2026-11-23', 'Y', false],
      ]);
    });
  });
});
