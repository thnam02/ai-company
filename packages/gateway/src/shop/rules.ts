import type { CheckResult } from '@ai-company/core';
import { CHANNELS, type Channel, type Product, type ShopData } from './data.ts';
import { unitEconomics } from './numbers.ts';

// The shop's hard rules as code (ADR 0006). The prompts still state them,
// but these checks decide: they run on every shop proposal before any
// reviewer sees it (gate 3), and a failure sends the work back with the reason.

export const PROPOSAL_TOOLS = ['shop.propose_listing', 'shop.propose_price', 'shop.propose_content', 'shop.draft_reply', 'shop.propose_review_reply'] as const;
export type ProposalTool = (typeof PROPOSAL_TOOLS)[number];
export const CONTENT_KINDS = ['video_script', 'livestream_plan', 'caption', 'koc_brief', 'image_brief'] as const;
export const MAX_TITLE_CHARS = 120;
const MAX_TEXT = 20_000;
const MAX_REPLIES = 10;

export type Proposal =
  | { tool: 'shop.propose_listing'; sku: string; channel: Channel | 'both'; title?: string; description?: string; attributes?: Record<string, string>; reason: string }
  | { tool: 'shop.propose_price'; sku: string; channel: Channel; price: number; reason: string }
  | { tool: 'shop.propose_content'; sku: string; kind: (typeof CONTENT_KINDS)[number]; content: string; aiLabel: boolean }
  | { tool: 'shop.draft_reply'; replies: { conversationId: string; text: string }[] }
  | { tool: 'shop.propose_review_reply'; replies: { reviewId: string; text: string }[] };

export function isProposalTool(tool: string): tool is ProposalTool {
  return (PROPOSAL_TOOLS as readonly string[]).includes(tool);
}

/** Reads a proposal's input; problems are written for the model to fix. */
export function parseProposal(tool: ProposalTool, input: unknown): { ok: true; value: Proposal } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const o = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  if (!o) return { ok: false, problems: ['input must be an object'] };
  const str = (name: string, required: boolean): string | undefined => {
    const v = o[name];
    if (v === undefined || v === '') {
      if (required) problems.push(`"${name}" is required`);
      return undefined;
    }
    if (typeof v !== 'string' || !v.trim()) {
      problems.push(`"${name}" must be non-empty text`);
      return undefined;
    }
    if (v.length > MAX_TEXT) problems.push(`"${name}" is too long (${v.length} characters, at most ${MAX_TEXT})`);
    return v.trim();
  };
  const channel = (allowBoth: boolean): Channel | 'both' => {
    const v = o.channel;
    if (typeof v === 'string' && ((CHANNELS as readonly string[]).includes(v) || (allowBoth && v === 'both'))) return v as Channel | 'both';
    problems.push(`"channel" must be ${allowBoth ? 'shopee, tiktok or both' : 'shopee or tiktok'}`);
    return 'shopee';
  };
  const list = <T>(name: string, idField: string, make: (id: string, text: string) => T): T[] => {
    const v = o[name];
    if (!Array.isArray(v) || !v.length || v.length > MAX_REPLIES) {
      problems.push(`"${name}" must be a list of 1 to ${MAX_REPLIES} items`);
      return [];
    }
    return v.flatMap((item, i) => {
      const r = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      const id = r[idField];
      const text = r.text;
      if (typeof id !== 'string' || !id.trim() || typeof text !== 'string' || !text.trim()) {
        problems.push(`${name}[${i}] needs "${idField}" and "text"`);
        return [];
      }
      return [make(id.trim(), text.trim())];
    });
  };
  let value: Proposal;
  switch (tool) {
    case 'shop.propose_listing': {
      const sku = str('sku', true) ?? '';
      const ch = channel(true);
      const title = str('title', false);
      const description = str('description', false);
      let attributes: Record<string, string> | undefined;
      if (o.attributes !== undefined) {
        const a = o.attributes;
        if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.values(a).every((x) => typeof x === 'string')) problems.push('"attributes" must be an object of name → text');
        else attributes = a as Record<string, string>;
      }
      if (!title && !description && !attributes) problems.push('propose at least one of "title", "description" or "attributes"');
      value = { tool, sku, channel: ch, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(attributes ? { attributes } : {}), reason: str('reason', true) ?? '' };
      break;
    }
    case 'shop.propose_price': {
      const sku = str('sku', true) ?? '';
      const ch = channel(false) as Channel;
      const price = o.price;
      if (!Number.isSafeInteger(price) || (price as number) <= 0) problems.push('"price" must be a whole number of VND');
      value = { tool, sku, channel: ch, price: price as number, reason: str('reason', true) ?? '' };
      break;
    }
    case 'shop.propose_content': {
      const sku = str('sku', true) ?? '';
      const kind = o.kind;
      if (typeof kind !== 'string' || !(CONTENT_KINDS as readonly string[]).includes(kind)) problems.push(`"kind" must be one of ${CONTENT_KINDS.join(', ')}`);
      if (typeof o.ai_label !== 'boolean') problems.push('"ai_label" must be true or false: true when the content was made or heavily edited by AI (the platform requires the label)');
      value = { tool, sku, kind: kind as (typeof CONTENT_KINDS)[number], content: str('content', true) ?? '', aiLabel: o.ai_label === true };
      break;
    }
    case 'shop.draft_reply':
      value = { tool, replies: list('replies', 'conversation_id', (conversationId, text) => ({ conversationId, text })) };
      break;
    case 'shop.propose_review_reply':
      value = { tool, replies: list('replies', 'review_id', (reviewId, text) => ({ reviewId, text })) };
      break;
  }
  return problems.length ? { ok: false, problems } : { ok: true, value };
}

/** Gate 3 for a shop proposal: every hard rule that code can decide. */
export function shopChecks(finalAction: { tool: string; input: unknown } | null, data: ShopData): CheckResult[] {
  if (!finalAction || !isProposalTool(finalAction.tool)) return [];
  const parsed = parseProposal(finalAction.tool, finalAction.input);
  if (!parsed.ok) return [fail('shop.schema', parsed.problems)];
  const p = parsed.value;
  const results: CheckResult[] = [pass('shop.schema', 'the proposal is complete')];

  // Each customer-facing text, with the product it is about (when known).
  const texts: { where: string; text: string; product: Product | undefined }[] = [];
  const refs: string[] = [];
  let product: Product | undefined;
  if ('sku' in p) {
    product = data.product(p.sku);
    results.push(product ? pass('shop.sku', `${product.sku} is in the KB`) : fail('shop.sku', [`SKU "${p.sku}" is not in the KB; use a SKU from shop_kb`]));
    if (!product) return results;
  }
  switch (p.tool) {
    case 'shop.propose_listing':
      if (p.title) texts.push({ where: 'the title', text: p.title, product });
      if (p.description) texts.push({ where: 'the description', text: p.description, product });
      for (const [k, v] of Object.entries(p.attributes ?? {})) texts.push({ where: `attribute "${k}"`, text: v, product });
      if (p.title) results.push(titleCheck(p.title));
      break;
    case 'shop.propose_content':
      texts.push({ where: 'the content', text: p.content, product });
      break;
    case 'shop.propose_price':
      results.push(priceCheck(p.price, product!, p.channel, data));
      break;
    case 'shop.draft_reply':
      for (const r of p.replies) {
        const messages = data.chats({ conversationId: r.conversationId });
        if (!messages.length) refs.push(`conversation "${r.conversationId}" is not in the chat inbox`);
        const sku = messages.find((m) => m.sku)?.sku;
        texts.push({ where: `the reply to ${r.conversationId}`, text: r.text, product: sku ? data.product(sku) : undefined });
      }
      break;
    case 'shop.propose_review_reply':
      for (const r of p.replies) {
        const review = data.review(r.reviewId);
        if (!review) refs.push(`review "${r.reviewId}" is not in the reviews`);
        texts.push({ where: `the reply to review ${r.reviewId}`, text: r.text, product: review?.sku ? data.product(review.sku) : undefined });
      }
      break;
  }
  if (p.tool === 'shop.draft_reply' || p.tool === 'shop.propose_review_reply') {
    results.push(refs.length ? fail('shop.references', refs) : pass('shop.references', 'every conversation or review exists'));
  }
  if (!texts.length) return results;

  const policies = data.policies().map((x) => x.text.toLowerCase()).join('\n');
  results.push(
    check('shop.brands', texts.flatMap((t) => brandProblems(t.where, t.text, t.product, data.settings.otherBrands)), 'no other brand named'),
    check('shop.specs', texts.flatMap((t) => specProblems(t.where, t.text, t.product, data)), 'every spec matches the KB'),
    check('shop.promises', texts.flatMap((t) => promiseProblems(t.where, t.text, policies, data.settings.promisePhrases)), 'no promise beyond the KB policies'),
    check('shop.contact', texts.flatMap((t) => contactProblems(t.where, t.text)), 'no contact outside the platform'),
  );
  return results;
}

function titleCheck(title: string): CheckResult {
  const problems: string[] = [];
  if ([...title].length > MAX_TITLE_CHARS) problems.push(`the title has ${[...title].length} characters (at most ${MAX_TITLE_CHARS})`);
  // Keyword stuffing: the same word three times or more.
  const counts = new Map<string, number>();
  for (const w of title.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1)) counts.set(w, (counts.get(w) ?? 0) + 1);
  const stuffed = [...counts].filter(([, n]) => n >= 3).map(([w, n]) => `"${w}" ${n} times`);
  if (stuffed.length) problems.push(`the title repeats words (keyword stuffing): ${stuffed.join(', ')}`);
  return check('shop.title', problems, `${[...title].length} characters, no repeated keywords`);
}

function priceCheck(price: number, product: Product, channel: Channel, data: ShopData): CheckResult {
  const u = unitEconomics(product, channel, data.settings);
  if (price < u.floorPrice) {
    return fail('shop.price', [`${fmt(price)} is below the floor price ${fmt(u.floorPrice)} for ${product.sku} on ${channel} (cost, fees and the minimum margin): never propose a price under it`]);
  }
  // Inside the floor the price is the CEO's call: say where it stands, without refusing it.
  const notes = [`at or above the floor price ${fmt(u.floorPrice)}`];
  if (product.bandMin && product.bandMax) {
    notes.push(price < product.bandMin || price > product.bandMax ? `OUTSIDE this week's band ${fmt(product.bandMin)}–${fmt(product.bandMax)}` : `inside this week's band ${fmt(product.bandMin)}–${fmt(product.bandMax)}`);
  } else notes.push('no weekly band is set');
  // The facts the reviewer checks the proposal's reason against.
  const change = product.price ? (price - product.price) / product.price : 0;
  notes.push(`the current price is ${fmt(product.price)}, so this is a ${(change * 100).toFixed(1)}% change${Math.abs(change) > data.settings.maxDailyPriceChange ? `, more than ±${data.settings.maxDailyPriceChange * 100}% a day` : ''}`);
  notes.push(`break-even ROAS at this price ${unitEconomics(product, channel, data.settings, price).breakevenRoas ?? 'none: no profit before ads, do not run ads'}`);
  return pass('shop.price', notes.join('; '));
}

/** Other tool brands, unless the KB says this product officially fits that brand. */
function brandProblems(where: string, text: string, product: Product | undefined, brands: string[]): string[] {
  const allowed = new Set((product?.compatibleBrands ?? []).map((b) => b.toLowerCase()));
  return brands
    .filter((b) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(b)}(?![\\p{L}\\p{N}])`, 'iu').test(text) && !allowed.has(b.toLowerCase()))
    .map((b) => `${where} names ${b}: do not name other brands${product ? ` (the KB lists no official ${b} compatibility for ${product.sku})` : ''}`);
}

// A number and a unit, e.g. "20V", "45 Nm", "13mm", "2.0Ah", "6 tháng".
// Groups of exactly three digits are thousands ("1.500W", "11.000 vòng/phút"); anything else after a dot or comma is a decimal ("2.0Ah").
const SPEC = /(\d{1,3}(?:[.,]\d{3})+(?![.,]?\d)|\d+(?:[.,]\d+)?)\s?(mah|ah|nm|mm|cm|rpm|vòng\/phút|kg|w|v|tháng)(?![\p{L}])/giu;

function specNumber(s: string): number {
  return /^\d{1,3}([.,]\d{3})+$/.test(s) ? Number(s.replace(/[.,]/g, '')) : Number(s.replace(',', '.'));
}

function specTokens(text: string): string[] {
  return [...text.matchAll(SPEC)].map((m) => `${specNumber(m[1])}${m[2].toLowerCase()}`);
}

/** Every number with a unit must be in the KB row of the product (any product when the reply is not about one). */
function specProblems(where: string, text: string, product: Product | undefined, data: ShopData): string[] {
  const rows = product ? [product] : data.products();
  const known = new Set(rows.flatMap((p) => [...specTokens(`${p.name} ${p.specs} ${p.inBox}`), `${p.warrantyMonths}tháng`]));
  const unknown = [...new Set(specTokens(text))].filter((t) => !known.has(t));
  if (!unknown.length) return [];
  const kb = product ? ` (the KB says: ${product.specs || 'no specs'}; warranty ${product.warrantyMonths} months)` : '';
  return [`${where} states ${unknown.join(', ')}, which the KB does not have${product ? ` for ${product.sku}` : ''}: use only KB specs${kb}`];
}

function promiseProblems(where: string, text: string, policies: string, phrases: string[]): string[] {
  const lower = text.toLowerCase();
  return phrases.filter((ph) => lower.includes(ph.toLowerCase()) && !policies.includes(ph.toLowerCase())).map((ph) => `${where} promises "${ph}", which no KB policy offers`);
}

const PHONE = /(?<![\d.,])(?:\+?84|0)(?:[\s.-]?\d){8,9}(?![\d])/;
const OFF_PLATFORM = /zalo|facebook|messenger|fb\.com|https?:\/\/|www\./i;

function contactProblems(where: string, text: string): string[] {
  const problems: string[] = [];
  if (PHONE.test(text)) problems.push(`${where} has a phone number`);
  const m = OFF_PLATFORM.exec(text);
  if (m) problems.push(`${where} points outside the platform ("${m[0]}"): keep the customer on Shopee/TikTok chat`);
  return problems;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function fmt(vnd: number): string {
  return `${vnd.toLocaleString('vi-VN')}đ`;
}

function check(name: string, problems: string[], okDetail: string): CheckResult {
  return problems.length ? fail(name, problems) : pass(name, okDetail);
}
function fail(name: string, problems: string[]): CheckResult {
  return { name, ok: false, detail: problems.join('; ') };
}
function pass(name: string, detail: string): CheckResult {
  return { name, ok: true, detail };
}
