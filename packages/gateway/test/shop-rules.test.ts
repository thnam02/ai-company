import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseProposal, shopChecks } from '../src/shop/rules.ts';
import { shopData } from './shop-fixtures.ts';


const byName = (results: { name: string; ok: boolean; detail: string }[]) => Object.fromEntries(results.map((r) => [r.name, r]));

describe('shop rules as code (S1)', () => {
  test('a proposal needs its fields; the problems say what to fix', () => {
    assert.deepEqual(parseProposal('shop.propose_content', { sku: 'A', kind: 'poem', content: 'x' }), {
      ok: false,
      problems: ['"kind" must be one of video_script, livestream_plan, caption, koc_brief, image_brief', '"ai_label" must be true or false: true when the content was made or heavily edited by AI (the platform requires the label)'],
    });
    assert.deepEqual((parseProposal('shop.propose_listing', { sku: 'A', channel: 'both', reason: 'r' }) as any).problems, ['propose at least one of "title", "description" or "attributes"']);
    assert.deepEqual((parseProposal('shop.draft_reply', { replies: [] }) as any).problems, ['"replies" must be a list of 1 to 10 items']);
    assert.equal(parseProposal('shop.propose_price', { sku: 'A', channel: 'shopee', price: 1_000, reason: 'r' }).ok, true);
  });

  test('a good listing passes every check', () => {
    const r = byName(shopChecks({ tool: 'shop.propose_listing', input: { sku: 'DCJZ2040', channel: 'both', title: 'Máy khoan pin DongCheng DCJZ2040 20V 45Nm đầu 13mm kèm 2 pin sạc - Chính hãng BH 6 tháng', reason: 'CTR thấp' } }, shopData()));
    assert.deepEqual(Object.values(r).filter((c) => !c.ok), []);
    assert.deepEqual(Object.keys(r), ['shop.schema', 'shop.sku', 'shop.title', 'shop.brands', 'shop.specs', 'shop.promises', 'shop.contact']);
  });

  test('the hard rules fail with the reason: brands, specs, promises, contact, title, unknown SKU', () => {
    const d = shopData();
    const r = byName(
      shopChecks(
        {
          tool: 'shop.propose_listing',
          input: {
            sku: 'DCJZ2040',
            channel: 'shopee',
            title: `Máy khoan khoan khoan DongCheng ${'x'.repeat(100)}`,
            description: 'Mạnh như Makita, 60Nm, tặng mũi khoan. Zalo 0912345678',
            reason: 'thử',
          },
        },
        d,
      ),
    );
    assert.match(r['shop.title'].detail, /the title has 132 characters \(at most 120\); the title repeats words \(keyword stuffing\): "khoan" 3 times/);
    assert.match(r['shop.brands'].detail, /the description names Makita: do not name other brands \(the KB lists no official Makita compatibility for DCJZ2040\)/);
    assert.match(r['shop.specs'].detail, /the description states 60nm, which the KB does not have for DCJZ2040: use only KB specs \(the KB says: 20V; 45Nm; đầu kẹp 13mm; 2 pin 2.0Ah; warranty 6 months\)/);
    assert.equal(r['shop.promises'].detail, 'the description promises "tặng", which no KB policy offers');
    assert.match(r['shop.contact'].detail, /has a phone number; .*\("Zalo"\)/);

    // A battery the KB marks as Makita-compatible may say so.
    const battery = byName(shopChecks({ tool: 'shop.propose_listing', input: { sku: 'DCPB20M', channel: 'tiktok', title: 'Pin DongCheng 20V 2.0Ah dùng cho máy chân Makita', reason: 'r' } }, d));
    assert.equal(battery['shop.brands'].ok, true);

    // A policy that offers it makes the promise allowed.
    const reply = byName(shopChecks({ tool: 'shop.draft_reply', input: { replies: [{ conversation_id: 'C1', text: 'Dạ shop đổi mới trong 7 ngày nếu máy lỗi do nhà sản xuất ạ.' }] } }, d));
    assert.equal(reply['shop.promises'].ok, true);
    assert.equal(reply['shop.references'].ok, true);

    const unknown = byName(shopChecks({ tool: 'shop.propose_price', input: { sku: 'NOPE', channel: 'shopee', price: 1, reason: 'r' } }, d));
    assert.equal(unknown['shop.sku'].detail, 'SKU "NOPE" is not in the KB; use a SKU from shop_kb');
  });

  test('specs read Vietnamese thousands separators', () => {
    const d = shopData();
    d.productList[0] = { ...d.productList[0], specs: '1500W; 11000 vòng/phút; 2.0Ah' };
    const ok = byName(shopChecks({ tool: 'shop.propose_listing', input: { sku: 'DCJZ2040', channel: 'shopee', description: 'Công suất 1.500W, 11.000 vòng/phút, pin 2.0Ah', reason: 'r' } }, d));
    assert.equal(ok['shop.specs'].ok, true, ok['shop.specs'].detail);
    const bad = byName(shopChecks({ tool: 'shop.propose_listing', input: { sku: 'DCJZ2040', channel: 'shopee', description: 'Công suất 1.800W', reason: 'r' } }, d));
    assert.match(bad['shop.specs'].detail, /states 1800w/);
  });

  test('replies must answer real conversations and reviews', () => {
    const r = byName(shopChecks({ tool: 'shop.propose_review_reply', input: { replies: [{ review_id: 'R404', text: 'Cảm ơn anh/chị' }] } }, shopData()));
    assert.equal(r['shop.references'].detail, 'review "R404" is not in the reviews');
  });

  test('prices: never under the floor; the band and the daily step are shown to the CEO, not refused', () => {
    const d = shopData();
    const low = byName(shopChecks({ tool: 'shop.propose_price', input: { sku: 'DCJZ2040', channel: 'shopee', price: 1_000_000, reason: 'đối thủ hạ giá' } }, d));
    assert.equal(low['shop.price'].ok, false);
    assert.match(low['shop.price'].detail, /1\.000\.000đ is below the floor price 1\.109\.000đ for DCJZ2040 on shopee/);

    const out = byName(shopChecks({ tool: 'shop.propose_price', input: { sku: 'DCJZ2040', channel: 'shopee', price: 1_300_000, reason: 'r' } }, d));
    assert.equal(out['shop.price'].ok, true);
    assert.equal(out['shop.price'].detail, 'at or above the floor price 1.109.000đ; OUTSIDE this week\'s band 1.400.000đ–1.600.000đ; the current price is 1.500.000đ, so this is a -13.3% change, more than ±5% a day; break-even ROAS at this price 6.28');

    const inside = byName(shopChecks({ tool: 'shop.propose_price', input: { sku: 'DCJZ2040', channel: 'shopee', price: 1_450_000, reason: 'r' } }, d));
    assert.equal(inside['shop.price'].detail, "at or above the floor price 1.109.000đ; inside this week's band 1.400.000đ–1.600.000đ; the current price is 1.500.000đ, so this is a -3.3% change; break-even ROAS at this price 4.45");
  });

  test('other tools are not shop proposals', () => {
    assert.deepEqual(shopChecks({ tool: 'email.send', input: {} }, shopData()), []);
    assert.deepEqual(shopChecks(null, shopData()), []);
  });
});
