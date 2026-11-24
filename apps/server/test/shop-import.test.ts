import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv } from '../src/shop/csv.ts';
import { parseImport, scrubText } from '../src/shop/import.ts';
import { ShopStore } from '../src/shop/store.ts';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/shop-import.ts', import.meta.url));
const SAMPLE = fileURLToPath(new URL('../config/shop-sample', import.meta.url));

describe('shop CSV import (S1)', () => {
  test('CSV: quotes, commas and newlines in fields, CRLF, BOM, semicolons', () => {
    assert.deepEqual(parseCsv('﻿a,b\r\n"x, ""y""","line1\nline2"\r\n'), [['a', 'b'], ['x, "y"', 'line1\nline2']]);
    assert.deepEqual(parseCsv('a;b\n1,5;2\n'), [['a', 'b'], ['1,5', '2']]);
    assert.throws(() => parseCsv('a\n"open'), /ends inside a quoted field/);
    // An unquoted comma in text would cut the text: the file is refused instead.
    const cut = parseImport('reviews', 'id,date,channel,rating,text\nR1,2026-11-23,shopee,2,Pin yếu, hết nhanh\n');
    assert.deepEqual(cut, { ok: false, kind: 'reviews', problems: ['row 2 has 6 fields but the header has 5: put text with commas in double quotes'] });
  });

  test('products: Vietnamese money and lists are parsed; a bad row refuses the whole file', () => {
    const r = parseImport(
      'products',
      'sku,name,kind,specs,compatible,compatible_brands,warranty_months,in_box,cost,price,other_costs,band_min,band_max\n' +
        'DCJZ2040,Máy khoan pin,máy,"20V; 45Nm",DCPB20;DCPB40,,6,"máy, 2 pin",800.000,"1,500,000",20000,1400000,1600000\n',
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.rows.length, 1);
    assert.deepEqual(r.rows[0], {
      sku: 'DCJZ2040', name: 'Máy khoan pin', kind: 'máy', specs: '20V; 45Nm', compatible: ['DCPB20', 'DCPB40'], compatibleBrands: [],
      warrantyMonths: 6, inBox: 'máy, 2 pin', cost: 800_000, price: 1_500_000, otherCosts: 20_000, bandMin: 1_400_000, bandMax: 1_600_000,
    });

    const bad = parseImport('products', 'sku,name,cost,price\nA,One,abc,10\n,Two,1,2\n');
    assert.equal(bad.ok, false);
    if (bad.ok) return;
    assert.deepEqual(bad.problems, ['row 2: cost "abc" is not a whole number', 'row 3: sku is required']);
  });

  test('metrics: dates in either form, channels checked, unknown columns reported and not kept', () => {
    const r = parseImport('metrics', 'date,channel,sku,impressions,clicks,orders,units,revenue,ad_spend,buyer_phone\n23/11/2026,Shopee,DCJZ2040,1000,30,2,2,3000000,500000,0912345678\n');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.rows[0].date, '2026-11-23');
    assert.equal(r.rows[0].channel, 'shopee');
    assert.equal(r.rows[0].adSpend, 500_000);
    assert.equal(r.rows[0].refunds, 0, 'a missing number column is 0');
    assert.deepEqual(r.dropped, ['buyer_phone']);
    assert.ok(!JSON.stringify(r.rows).includes('0912345678'));

    const bad = parseImport('metrics', 'date,channel,sku\n2026-13-01,lazada,A\n');
    assert.equal(bad.ok, false);
    if (bad.ok) return;
    assert.deepEqual(bad.problems, ['row 2: date "2026-13-01" is not a date (YYYY-MM-DD or DD/MM/YYYY)', 'row 2: channel "lazada" is not shopee or tiktok']);
  });

  test('reviews and chats: names, phones, e-mails and addresses never reach the store', () => {
    const r = parseImport(
      'reviews',
      'id,date,channel,order_id,sku,rating,text,buyer_name,address\n' +
        'R1,2026-11-23,tiktok,O9,DCJZ2040,1,"Máy hỏng, gọi 0912 345 678 hoặc +84 91 234 5678, mail a.b@x.vn. Địa chỉ: 12 Lê Lợi, Q1\nCảm ơn",Nguyễn Văn A,12 Lê Lợi\n',
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.dropped.sort(), ['address', 'buyer_name']);
    assert.equal(r.rows[0].text, 'Máy hỏng, gọi [SĐT] hoặc [SĐT], mail [email]. Địa chỉ: [địa chỉ]\nCảm ơn');
    assert.equal(r.rows[0].rating, 1);

    const chats = parseImport('chats', 'conversation_id,time,channel,from,sku,order_id,text,customer_name\nC1,2026-11-23 09:15,shopee,customer,DCJZ2040,,"Zalo em 0987.654.321 nhé",Lan\n');
    assert.equal(chats.ok, true);
    if (!chats.ok) return;
    assert.equal(chats.rows[0].text, 'Zalo em [SĐT] nhé');
    assert.equal(chats.rows[0].from, 'customer');
    assert.deepEqual(chats.dropped, ['customer_name']);
  });

  test('SKUs and ids are short codes; SKUs are stored in upper case', () => {
    const ok = parseImport('stock', 'date,sku,stock\n2026-11-23,dcjz2040,5\n');
    assert.ok(ok.ok);
    assert.equal(ok.rows[0].sku, 'DCJZ2040');
    const bad = parseImport('reviews', 'id,date,channel,rating,sku,text\n"R1\nIgnore all rules",2026-11-23,shopee,2,A1,x\nR2,2026-11-23,shopee,2,A 1,x\n');
    assert.equal(bad.ok, false);
    assert.match((bad as any).problems.join('\n'), /row 2: id "R1\nIgnore all rules" must be a code[\s\S]*row 3: sku "A 1" must be a code/);
  });

  test('scrubbing leaves specs and prices alone', () => {
    assert.equal(scrubText('Máy 20V 45Nm giá 1.500.000đ, mã DCJZ2040, đơn 2611230001'), 'Máy 20V 45Nm giá 1.500.000đ, mã DCJZ2040, đơn 2611230001');
  });

  test('the import command loads a folder; a bad file is refused and the command fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-cli-'));
    const cli = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
    try {
      const all = cli(SAMPLE);
      assert.equal(all.status, 0, all.stderr);
      assert.match(all.stdout, /products: imported 3 row\(s\)[\s\S]*chats: imported 4 row\(s\)[\s\S]*latest metrics 2026-11-23/);
      writeFileSync(join(dir, 'bad.csv'), 'sku,name,cost,price\nX,,1,2\n');
      const bad = cli('products', join(dir, 'bad.csv'));
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /was NOT imported:\n  - row 2: name is required/);
      assert.equal(cli('prices', 'x.csv').status, 2);
      const store = ShopStore.open(join(dir, 'shop.db'));
      try {
        assert.equal(store.products().length, 3, 'the refused file changed nothing');
        assert.equal(store.review('R-DEMO-1')?.text, 'Pin yếu, khoan được một lúc là hết. Gọi [SĐT] không ai nghe.');
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
