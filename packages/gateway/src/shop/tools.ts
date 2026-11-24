import { ToolInputError, type ToolExecutor } from '../registry.ts';
import { writeOnce, type Workspace } from '../workspace.ts';
import { CHANNELS, type Channel, type DailyMetric, type Product, type ShopData } from './data.ts';
import { daysBefore, round, summarize, unitEconomics, type Summary } from './numbers.ts';
import { CONTENT_KINDS, PROPOSAL_TOOLS, fmt, parseProposal, type ProposalTool } from './rules.ts';

// The shop team's tools (ADR 0006). Read tools are tier 0 and hand over
// numbers computed by code. Proposal tools are tier 3 final actions: they run
// only after the CEO approves, and in phase 1 they only file the approved
// proposal under outbox/shop/ for the CEO to apply in Seller Center.

const MAX_ROWS = 40;
const MAX_DAYS = 90;

export function shopTools(data: ShopData, ws: Workspace): ToolExecutor[] {
  return [...readTools(data), ...proposalTools(data, ws)];
}

function readTools(data: ShopData): ToolExecutor[] {
  return [
    {
      name: 'shop.kb',
      description:
        'The product knowledge base: the only source of specs, compatibility, warranty, prices and shop policies. Give a SKU for one product with its numbers per channel, a query to search names and specs, or nothing for the full list.',
      parameters: {
        type: 'object',
        properties: { sku: { type: 'string' }, query: { type: 'string' }, policies: { type: 'boolean', description: 'Also list the shop policies (warranty, returns)' } },
      },
      dedupesByKey: true,
      run: async (input) => {
        const o = obj(input);
        const sku = optString(o, 'sku');
        const query = optString(o, 'query')?.toLowerCase();
        const out: string[] = [];
        if (sku) {
          const p = data.product(sku);
          if (!p) throw new ToolInputError(`SKU "${sku}" is not in the KB. Known SKUs: ${data.products().slice(0, 30).map((x) => x.sku).join(', ') || '(none: the KB is empty)'}`);
          out.push(productDetail(p, data));
        } else {
          const list = data.products().filter((p) => !query || `${p.sku} ${p.name} ${p.specs} ${p.kind}`.toLowerCase().includes(query));
          out.push(list.length ? table(['SKU', 'Tên', 'Loại', 'Thông số', 'Giá', 'BH (tháng)'], list.slice(0, MAX_ROWS).map((p) => [p.sku, p.name, p.kind, p.specs, fmt(p.price), String(p.warrantyMonths)])) : 'Không có sản phẩm nào khớp.');
          if (list.length > MAX_ROWS) out.push(`… ${list.length - MAX_ROWS} more; narrow the query`);
        }
        if (o.policies === true) out.push('', '## Chính sách', ...(data.policies().map((x) => `- ${x.topic}: ${x.text}`) || []), data.policies().length ? '' : '(no policies in the KB)');
        return out.join('\n');
      },
    },
    {
      name: 'shop.metrics',
      description:
        'Per SKU and channel for a period: impressions, clicks, CTR, orders, CVR, revenue, ad spend, real profit, real ROAS against break-even ROAS, cancel and return rates. Numbers are computed by code from the imported data.',
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: 'Days back from the latest data (default 7)' },
          to: { type: 'string', description: 'Last day, YYYY-MM-DD (default: the latest data)' },
          sku: { type: 'string' },
          channel: { type: 'string', enum: [...CHANNELS] },
        },
      },
      dedupesByKey: true,
      run: async (input) => {
        const o = obj(input);
        const { from, to } = period(data, o);
        const rows = data.metrics({ from, to, ...(optString(o, 'sku') ? { sku: optString(o, 'sku')! } : {}), ...(optChannel(o) ? { channel: optChannel(o)! } : {}) });
        if (!rows.length) return `Không có dữ liệu từ ${from} đến ${to}.`;
        return `Từ ${from} đến ${to}:\n${summaryTable(summarize(rows, productMap(data), data.settings))}`;
      },
    },
    {
      name: 'shop.breakeven',
      description: 'Per SKU and channel: price, cost, profit before ads, break-even ROAS, target ROAS, floor price and the weekly price band. "KHÔNG CHẠY ADS" when ads cannot pay off.',
      parameters: { type: 'object', properties: { sku: { type: 'string' } } },
      dedupesByKey: true,
      run: async (input) => {
        const sku = optString(obj(input), 'sku');
        const list = sku ? [data.product(sku)].filter((p): p is Product => !!p) : data.products();
        if (!list.length) return sku ? `SKU "${sku}" is not in the KB.` : 'The KB is empty.';
        const rows = list.slice(0, MAX_ROWS).flatMap((p) =>
          CHANNELS.map((ch) => {
            const u = unitEconomics(p, ch, data.settings);
            return [p.sku, ch, fmt(p.price), fmt(p.cost), fmt(u.profitBeforeAds), u.noAds ? 'KHÔNG CHẠY ADS' : String(u.breakevenRoas), u.targetRoas === null ? '-' : String(u.targetRoas), fmt(u.floorPrice), p.bandMin && p.bandMax ? `${fmt(p.bandMin)}–${fmt(p.bandMax)}` : '-'];
          }),
        );
        return table(['SKU', 'Sàn', 'Giá', 'Giá vốn', 'Lãi trước ads', 'ROAS hòa vốn', 'ROAS mục tiêu', 'Giá sàn', 'Khung giá tuần'], rows);
      },
    },
    {
      name: 'shop.competitors',
      description: 'Competitor prices, ratings and sales per SKU from the CEO\'s files, with our price. Rows marked "nghi ngờ" (suspect) jumped unrealistically: do not react to them.',
      parameters: { type: 'object', properties: { sku: { type: 'string' }, days: { type: 'integer', description: 'Days back (default 14)' } } },
      dedupesByKey: true,
      run: async (input) => {
        const o = obj(input);
        const last = data.lastMetricsDate() ?? new Date().toISOString().slice(0, 10);
        const rows = data.competitors({ ...(optString(o, 'sku') ? { sku: optString(o, 'sku')! } : {}), from: daysBefore(last, days(o, 14)) });
        if (!rows.length) return 'Không có dữ liệu đối thủ.';
        return table(
          ['Ngày', 'SKU', 'Giá shop', 'Đối thủ', 'Tiêu đề', 'Giá', 'Đánh giá', 'Đã bán', 'Ghi chú'],
          rows.slice(-MAX_ROWS).map((c) => [c.date, c.sku, data.product(c.sku) ? fmt(data.product(c.sku)!.price) : '-', c.competitor, c.title, fmt(c.price), c.rating === null ? '-' : String(c.rating), c.sold === null ? '-' : String(c.sold), c.suspect ? 'nghi ngờ' : '']),
        );
      },
    },
    {
      name: 'shop.reviews',
      description: 'Customer reviews (names and phone numbers removed). Filter by stars, SKU and days back.',
      parameters: { type: 'object', properties: { max_rating: { type: 'integer' }, sku: { type: 'string' }, days: { type: 'integer', description: 'Days back (default 7)' } } },
      dedupesByKey: true,
      run: async (input) => {
        const o = obj(input);
        const last = data.lastMetricsDate() ?? new Date().toISOString().slice(0, 10);
        const maxRating = o.max_rating === undefined ? undefined : o.max_rating;
        if (maxRating !== undefined && !(Number.isInteger(maxRating) && (maxRating as number) >= 1 && (maxRating as number) <= 5)) throw new ToolInputError('"max_rating" must be a whole number from 1 to 5');
        const rows = data.reviews({ from: daysBefore(last, days(o, 7)), ...(maxRating !== undefined ? { maxRating: maxRating as number } : {}), ...(optString(o, 'sku') ? { sku: optString(o, 'sku')! } : {}) });
        if (!rows.length) return 'Không có đánh giá nào khớp.';
        return rows.slice(-MAX_ROWS).map((r) => `- review_id ${r.id} · ${r.date} · ${r.channel} · ${r.sku} · ${r.rating}★ · "${oneLine(r.text)}"`).join('\n');
      },
    },
    {
      name: 'shop.chats',
      description: 'Customer conversations waiting for a reply (the last message is from the customer), with the recent messages. Names and phone numbers are removed.',
      parameters: { type: 'object', properties: { conversation_id: { type: 'string' } } },
      dedupesByKey: true,
      run: async (input) => {
        const id = optString(obj(input), 'conversation_id');
        const messages = data.chats(id ? { conversationId: id } : {});
        const byConv = new Map<string, typeof messages>();
        for (const m of messages) (byConv.get(m.conversationId) ?? byConv.set(m.conversationId, []).get(m.conversationId)!).push(m);
        const waiting = [...byConv.values()].filter((list) => id || list[list.length - 1].from === 'customer').slice(0, 10);
        if (!waiting.length) return id ? `Conversation "${id}" is not in the chat inbox.` : 'Không có hội thoại nào chờ trả lời.';
        return waiting
          .map((list) => {
            const head = list[0];
            return [`## conversation_id ${head.conversationId} · ${head.channel}${head.sku ? ` · SKU ${head.sku}` : ''}`, ...list.slice(-8).map((m) => `- ${m.time} ${m.from === 'customer' ? 'Khách' : 'Shop'}: ${oneLine(m.text)}`)].join('\n');
          })
          .join('\n\n');
      },
    },
    {
      name: 'shop.daily_summary',
      description:
        "The morning report's numbers for a day (default: the latest data): totals against the day before and the 7-day average, the 3 most and least profitable SKUs, low stock. Copy its tables unchanged into the report.",
      parameters: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' } } },
      dedupesByKey: true,
      run: async (input) => dailySummary(data, optString(obj(input), 'date')),
    },
  ];
}

function proposalTools(data: ShopData, ws: Workspace): ToolExecutor[] {
  const describe: Record<ProposalTool, { description: string; parameters: Record<string, unknown> }> = {
    'shop.propose_listing': {
      description: 'Propose a new title, description or attributes for a listing. Tier 3: propose it as your final action; the CEO approves it and applies it in Seller Center.',
      parameters: {
        type: 'object',
        properties: {
          sku: { type: 'string' },
          channel: { type: 'string', enum: [...CHANNELS, 'both'] },
          title: { type: 'string', description: 'At most 120 characters' },
          description: { type: 'string' },
          attributes: { type: 'object', additionalProperties: { type: 'string' } },
          reason: { type: 'string', description: 'The numbers behind the change' },
        },
        required: ['sku', 'channel', 'reason'],
      },
    },
    'shop.propose_price': {
      description: 'Propose a new price for a SKU on one channel. Tier 3: never below the floor price; the CEO decides.',
      parameters: {
        type: 'object',
        properties: { sku: { type: 'string' }, channel: { type: 'string', enum: [...CHANNELS] }, price: { type: 'integer', description: 'VND' }, reason: { type: 'string' } },
        required: ['sku', 'channel', 'price', 'reason'],
      },
    },
    'shop.propose_content': {
      description: 'Propose content for the CEO to approve before anyone films or posts it: a video script, a livestream plan, a caption, a KOC brief or an image brief. Tier 3.',
      parameters: {
        type: 'object',
        properties: {
          sku: { type: 'string' },
          kind: { type: 'string', enum: [...CONTENT_KINDS] },
          content: { type: 'string' },
          ai_label: { type: 'boolean', description: 'True when the platform AI label is needed (content made or heavily edited by AI)' },
        },
        required: ['sku', 'kind', 'content', 'ai_label'],
      },
    },
    'shop.draft_reply': {
      description: 'Draft replies to customer chats (1 to 10). Tier 3: a person reads and sends them; nothing is sent by this tool.',
      parameters: {
        type: 'object',
        properties: { replies: { type: 'array', items: { type: 'object', properties: { conversation_id: { type: 'string' }, text: { type: 'string' } }, required: ['conversation_id', 'text'] } } },
        required: ['replies'],
      },
    },
    'shop.propose_review_reply': {
      description: 'Draft public replies to reviews (1 to 10). Tier 3: the CEO approves them before they are posted.',
      parameters: {
        type: 'object',
        properties: { replies: { type: 'array', items: { type: 'object', properties: { review_id: { type: 'string' }, text: { type: 'string' } }, required: ['review_id', 'text'] } } },
        required: ['replies'],
      },
    },
  };
  return PROPOSAL_TOOLS.map((name) => ({
    name,
    ...describe[name],
    // The file is named after the key and written at most once.
    dedupesByKey: true,
    run: async (input, { idempotencyKey }) => {
      const parsed = parseProposal(name, input);
      if (!parsed.ok) throw new ToolInputError(parsed.problems.join('; '));
      const p = parsed.value;
      // What the CEO approved, with the shop's numbers at approval time. The
      // data may have been re-imported since the checks ran, so a price under
      // today's floor is flagged in the file and in the result.
      const product = p.tool === 'shop.propose_price' ? data.product(p.sku) : undefined;
      const floorPrice = product && p.tool === 'shop.propose_price' ? unitEconomics(product, p.channel, data.settings).floorPrice : null;
      const belowFloorNow = floorPrice !== null && p.tool === 'shop.propose_price' && p.price < floorPrice;
      const context = product ? { floorPrice, currentPrice: product.price, ...(belowFloorNow ? { warning: `below today's floor price ${fmt(floorPrice!)}: the shop data changed after the checks` } : {}) } : {};
      const kind = name.slice('shop.'.length);
      const r = writeOnce(ws, `outbox/shop/${kind}`, idempotencyKey, '.json', `${JSON.stringify({ tool: name, idempotencyKey, proposal: input, ...context }, null, 2)}\n`);
      const warn = belowFloorNow ? ` WARNING: the price is below today's floor price ${fmt(floorPrice!)} (the shop data changed after the checks); do not apply it without checking` : '';
      return r.existed
        ? `already filed as ${r.path}; not filed again${warn}`
        : `approved and filed as ${r.path} for the CEO to apply in Seller Center (nothing is sent to the shop in this version)${warn}`;
    },
  }));
}

/** Customer text on one line: a message cannot fake more rows or headings in the tool's output. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' / ');
}

function productDetail(p: Product, data: ShopData): string {
  const lines = [
    `## ${p.sku} · ${p.name}`,
    `- Loại: ${p.kind || '-'}`,
    `- Thông số: ${p.specs || '-'}`,
    `- Trong hộp: ${p.inBox || '-'}`,
    `- Bảo hành: ${p.warrantyMonths} tháng`,
    `- Tương thích: ${p.compatible.join(', ') || '-'}`,
    `- Tương thích chính thức với hãng khác: ${p.compatibleBrands.join(', ') || 'không'}`,
    `- Giá bán: ${fmt(p.price)} · giá vốn: ${fmt(p.cost)} · chi phí khác/đv: ${fmt(p.otherCosts)}`,
    `- Khung giá tuần: ${p.bandMin && p.bandMax ? `${fmt(p.bandMin)}–${fmt(p.bandMax)}` : 'chưa đặt'}`,
  ];
  for (const ch of CHANNELS) {
    const u = unitEconomics(p, ch, data.settings);
    lines.push(`- ${ch}: lãi trước ads ${fmt(u.profitBeforeAds)}, ROAS hòa vốn ${u.noAds ? 'KHÔNG CHẠY ADS' : u.breakevenRoas}, ROAS mục tiêu ${u.targetRoas ?? '-'}, giá sàn ${fmt(u.floorPrice)}`);
  }
  return lines.join('\n');
}

function summaryTable(rows: Summary[]): string {
  return table(
    ['SKU', 'Sàn', 'Hiển thị', 'CTR', 'Đơn', 'CVR', 'Doanh thu', 'Ads', 'Lãi thực', 'ROAS thực', 'ROAS hòa vốn', 'Hủy', 'Hoàn'],
    rows.slice(0, MAX_ROWS).map((s) => [
      s.sku + (s.unknownProduct ? ' (không có trong KB)' : ''),
      s.channel,
      String(s.impressions),
      pct(s.ctr),
      String(s.orders),
      pct(s.cvr),
      fmt(s.revenue),
      fmt(s.adSpend),
      s.profit === null ? 'không có dữ liệu' : fmt(s.profit),
      s.roas === null ? '-' : String(s.roas),
      s.breakevenRoas === null ? '-' : String(s.breakevenRoas),
      pct(s.cancelRate),
      pct(s.returnRate),
    ]),
  );
}

interface Totals {
  revenue: number;
  profit: number;
  adSpend: number;
  orders: number;
  cancelled: number;
  returned: number;
  unknown: number;
}

function totals(rows: DailyMetric[], data: ShopData): Totals {
  const sums = summarize(rows, productMap(data), data.settings);
  return {
    revenue: sums.reduce((n, s) => n + s.revenue, 0),
    profit: sums.reduce((n, s) => n + (s.profit ?? 0), 0),
    adSpend: sums.reduce((n, s) => n + s.adSpend, 0),
    orders: sums.reduce((n, s) => n + s.orders, 0),
    cancelled: rows.reduce((n, r) => n + r.cancelled, 0),
    returned: rows.reduce((n, r) => n + r.returned, 0),
    unknown: sums.filter((s) => s.unknownProduct).length,
  };
}

/** J0.1: the morning numbers, all computed here. */
export function dailySummary(data: ShopData, date?: string): string {
  const day = date ?? data.lastMetricsDate();
  if (!day) return 'Chưa có dữ liệu chỉ số: nhập file metrics trước.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ToolInputError('"date" must be YYYY-MM-DD');
  const today = data.metrics({ from: day, to: day });
  if (!today.length) return `Không có dữ liệu ngày ${day}.`;
  const prev = data.metrics({ from: daysBefore(day, 1), to: daysBefore(day, 1) });
  const week = data.metrics({ from: daysBefore(day, 7), to: daysBefore(day, 1) });
  const weekDays = new Set(week.map((r) => r.date)).size || 1;
  const t = totals(today, data);
  const p = totals(prev, data);
  const w = totals(week, data);
  const avg = (n: number) => Math.round(n / weekDays);
  const roas = (x: Totals) => (x.adSpend ? String(round(x.revenue / x.adSpend, 2)) : '-');
  const rate = (n: number, of: number) => (of ? pct(round(n / of, 4)) : '-');
  const out = [
    `# Số liệu ngày ${day}`,
    '',
    table(
      ['Chỉ số', day, 'Hôm trước', `TB ${weekDays} ngày`],
      [
        ['Doanh thu', fmt(t.revenue), fmt(p.revenue), fmt(avg(w.revenue))],
        ['Lãi thực', fmt(t.profit), fmt(p.profit), fmt(avg(w.profit))],
        ['Chi ads', fmt(t.adSpend), fmt(p.adSpend), fmt(avg(w.adSpend))],
        ['ROAS thực', roas(t), roas(p), roas(w)],
        ['Đơn', String(t.orders), String(p.orders), String(round(w.orders / weekDays, 1))],
        ['Tỷ lệ hủy', rate(t.cancelled, t.orders), rate(p.cancelled, p.orders), rate(w.cancelled, w.orders)],
        ['Tỷ lệ hoàn', rate(t.returned, t.orders), rate(p.returned, p.orders), rate(w.returned, w.orders)],
      ],
    ),
  ];
  if (t.unknown) out.push('', `Lưu ý: ${t.unknown} mã không có trong KB, lãi của chúng chưa tính được.`);
  const bySku = summarize(today, productMap(data), data.settings).filter((s) => s.profit !== null);
  const sorted = [...bySku].sort((a, b) => b.profit! - a.profit!);
  out.push('', '## Top 3 mã lãi nhất', summaryTable(sorted.slice(0, 3)), '', '## Top 3 mã lỗ nhất', summaryTable(sorted.slice(-3).reverse()));
  const low = stockDays(data, day);
  out.push('', '## Tồn kho', low.length ? table(['SKU', 'Tồn', 'Bán TB/ngày (7 ngày)', 'Số ngày bán còn lại'], low.map((s) => [s.sku, String(s.stock), String(s.perDay), s.days === null ? '-' : String(s.days)])) : 'Không có dữ liệu tồn kho.');
  return out.join('\n');
}

/** Stock and days of sales left per SKU, from the latest stock row and the 7-day average units. */
export function stockDays(data: ShopData, day: string): { sku: string; stock: number; perDay: number; days: number | null }[] {
  const latest = new Map<string, number>();
  for (const s of data.stock()) if (s.date <= day) latest.set(s.sku, s.stock);
  const week = data.metrics({ from: daysBefore(day, 6), to: day });
  return [...latest].map(([sku, stock]) => {
    const perDay = round(week.filter((r) => r.sku.toLowerCase() === sku.toLowerCase()).reduce((n, r) => n + r.units, 0) / 7, 1);
    return { sku, stock, perDay, days: perDay > 0 ? round(stock / perDay, 1) : null };
  }).sort((a, b) => (a.days ?? Infinity) - (b.days ?? Infinity));
}

function productMap(data: ShopData): Map<string, Product> {
  return new Map(data.products().map((p) => [p.sku, p]));
}

function period(data: ShopData, o: Record<string, unknown>): { from: string; to: string } {
  const to = optString(o, 'to') ?? data.lastMetricsDate() ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new ToolInputError('"to" must be YYYY-MM-DD');
  return { from: daysBefore(to, days(o, 7) - 1), to };
}

function days(o: Record<string, unknown>, fallback: number): number {
  if (o.days === undefined) return fallback;
  if (!Number.isInteger(o.days) || (o.days as number) < 1 || (o.days as number) > MAX_DAYS) throw new ToolInputError(`"days" must be a whole number from 1 to ${MAX_DAYS}`);
  return o.days as number;
}

function obj(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new ToolInputError('input must be an object');
  return input as Record<string, unknown>;
}

function optString(o: Record<string, unknown>, name: string): string | undefined {
  const v = o[name];
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string') throw new ToolInputError(`"${name}" must be text`);
  return v.trim();
}

function optChannel(o: Record<string, unknown>): Channel | undefined {
  const v = optString(o, 'channel');
  if (v === undefined) return undefined;
  if (!(CHANNELS as readonly string[]).includes(v)) throw new ToolInputError('"channel" must be shopee or tiktok');
  return v as Channel;
}

function pct(v: number | null): string {
  return v === null ? '-' : `${round(v * 100, 2)}%`;
}

function table(header: string[], rows: string[][]): string {
  const cell = (s: string) => s.replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ');
  return [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
}
