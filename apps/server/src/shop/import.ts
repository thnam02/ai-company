import { CHANNELS, type Channel, type ChatMessage, type CompetitorPrice, type DailyMetric, type Policy, type Product, type Review, type StockLevel } from '@ai-company/gateway';
import { csvRecords } from './csv.ts';

// The CEO's CSV exports become shop data here (ADR 0006). Only the columns
// listed below are kept: any other column (buyer name, phone, address) is
// dropped and named in the result. Free text from customers has phone
// numbers, e-mail addresses and "địa chỉ: …" lines replaced before it is
// stored. A name typed inside a message is not detected, and order and
// conversation ids are kept: they must be the platform's ids, never a buyer's
// name or phone, since agents see them and tool results are logged.
// SKUs and ids are short codes (they reach prompts and goal tags), and SKUs
// are stored in upper case so every lookup matches.

export interface ImportRows {
  products: Product;
  policies: Policy;
  metrics: DailyMetric;
  stock: StockLevel;
  competitors: Omit<CompetitorPrice, 'suspect'>;
  reviews: Review;
  chats: ChatMessage;
}
export type ImportKind = keyof ImportRows;
export const IMPORT_KINDS = ['products', 'policies', 'metrics', 'stock', 'competitors', 'reviews', 'chats'] as const satisfies readonly ImportKind[];

export type ParsedImport<K extends ImportKind> =
  | { ok: true; kind: K; rows: ImportRows[K][]; dropped: string[] }
  | { ok: false; kind: K; problems: string[] };

/** Reads one row; problems go to `bad`. */
type RowReader<T> = (f: Fields) => T;

const ID = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,59}$/;

class Fields {
  readonly problems: string[] = [];
  private readonly rec: Record<string, string>;
  constructor(rec: Record<string, string>) {
    this.rec = rec;
  }
  private has(name: string): string {
    return this.rec[name] ?? '';
  }
  text(name: string, required = false): string {
    const v = this.has(name);
    if (required && !v) this.problems.push(`${name} is required`);
    return v;
  }
  /** An id or SKU: a short code, never free text (it reaches prompts and goal tags). */
  id(name: string, required = false): string {
    const v = this.text(name, required);
    if (v && !ID.test(v)) this.problems.push(`${name} "${v.slice(0, 40)}" must be a code of letters, digits and . _ - / (at most 60 characters)`);
    return v;
  }
  sku(name: string, required = false): string {
    return this.id(name, required).toUpperCase();
  }
  list(name: string): string[] {
    return this.has(name).split(/[;|]/).map((s) => s.trim()).filter(Boolean);
  }
  int(name: string, required = false): number {
    const v = this.has(name);
    if (!v) {
      if (required) this.problems.push(`${name} is required`);
      return 0;
    }
    const n = wholeNumber(v);
    if (n === null) {
      this.problems.push(`${name} "${v}" is not a whole number`);
      return 0;
    }
    return n;
  }
  decimal(name: string): number | null {
    const v = this.has(name);
    if (!v) return null;
    const n = Number(v.replace(',', '.'));
    if (!Number.isFinite(n)) {
      this.problems.push(`${name} "${v}" is not a number`);
      return null;
    }
    return n;
  }
  date(name: string): string {
    const v = this.has(name);
    const d = isoDate(v);
    if (!d) this.problems.push(`${name} "${v}" is not a date (YYYY-MM-DD or DD/MM/YYYY)`);
    return d ?? '';
  }
  time(name: string): string {
    const v = this.has(name);
    const m = /^(\S+)(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
    const d = m && isoDate(m[1]);
    if (!m || !d) {
      this.problems.push(`${name} "${v}" is not a date and time (YYYY-MM-DD HH:MM)`);
      return '';
    }
    return m[2] ? `${d} ${m[2].padStart(2, '0')}:${m[3]}` : d;
  }
  channel(name: string): Channel {
    const v = this.has(name).toLowerCase().replace(/\s+/g, '');
    const c = v === 'tiktokshop' ? 'tiktok' : v;
    if (!CHANNELS.includes(c as Channel)) {
      this.problems.push(`${name} "${this.has(name)}" is not shopee or tiktok`);
      return 'shopee';
    }
    return c as Channel;
  }
}

const READERS: { [K in ImportKind]: { columns: string[]; read: RowReader<ImportRows[K]> } } = {
  products: {
    columns: ['sku', 'name', 'kind', 'specs', 'compatible', 'compatible_brands', 'warranty_months', 'in_box', 'cost', 'price', 'other_costs', 'band_min', 'band_max'],
    read: (f) => ({
      sku: f.sku('sku', true),
      name: f.text('name', true),
      kind: f.text('kind'),
      specs: f.text('specs'),
      compatible: f.list('compatible').map((x) => x.toUpperCase()),
      compatibleBrands: f.list('compatible_brands'),
      warrantyMonths: f.int('warranty_months'),
      inBox: f.text('in_box'),
      cost: f.int('cost', true),
      price: f.int('price', true),
      otherCosts: f.int('other_costs'),
      bandMin: f.int('band_min'),
      bandMax: f.int('band_max'),
    }),
  },
  policies: {
    columns: ['topic', 'text'],
    read: (f) => ({ topic: f.text('topic', true), text: f.text('text', true) }),
  },
  metrics: {
    columns: ['date', 'channel', 'sku', 'impressions', 'clicks', 'orders', 'units', 'revenue', 'ad_spend', 'voucher_cost', 'cancelled', 'returned', 'refunds'],
    read: (f) => ({
      date: f.date('date'),
      channel: f.channel('channel'),
      sku: f.sku('sku', true),
      impressions: f.int('impressions'),
      clicks: f.int('clicks'),
      orders: f.int('orders'),
      units: f.int('units'),
      revenue: f.int('revenue'),
      adSpend: f.int('ad_spend'),
      voucherCost: f.int('voucher_cost'),
      cancelled: f.int('cancelled'),
      returned: f.int('returned'),
      refunds: f.int('refunds'),
    }),
  },
  stock: {
    columns: ['date', 'sku', 'stock'],
    read: (f) => ({ date: f.date('date'), sku: f.sku('sku', true), stock: f.int('stock', true) }),
  },
  competitors: {
    columns: ['date', 'sku', 'competitor', 'title', 'price', 'rating', 'sold'],
    read: (f) => {
      const sold = f.text('sold') ? f.int('sold') : null;
      return { date: f.date('date'), sku: f.sku('sku', true), competitor: f.text('competitor', true).replace(/\s+/g, ' '), title: f.text('title').replace(/\s+/g, ' '), price: f.int('price', true), rating: f.decimal('rating'), sold };
    },
  },
  reviews: {
    columns: ['id', 'date', 'channel', 'order_id', 'sku', 'rating', 'text'],
    read: (f) => {
      const rating = f.int('rating', true);
      if (rating < 1 || rating > 5) f.problems.push(`rating ${rating} is not 1 to 5`);
      return { id: f.id('id', true), date: f.date('date'), channel: f.channel('channel'), orderId: f.id('order_id'), sku: f.sku('sku'), rating, text: scrubText(f.text('text')) };
    },
  },
  chats: {
    columns: ['conversation_id', 'time', 'channel', 'from', 'sku', 'order_id', 'text'],
    read: (f) => {
      const from = f.text('from').toLowerCase();
      if (from !== 'customer' && from !== 'shop') f.problems.push(`from "${from}" is not customer or shop`);
      return {
        conversationId: f.id('conversation_id', true),
        time: f.time('time'),
        channel: f.channel('channel'),
        from: from === 'shop' ? 'shop' : 'customer',
        sku: f.sku('sku'),
        orderId: f.id('order_id'),
        text: scrubText(f.text('text', true)),
      };
    },
  },
};

/** Parses a whole file; any bad row refuses the file, so an import is all or nothing. */
export function parseImport<K extends ImportKind>(kind: K, text: string): ParsedImport<K> {
  const reader = READERS[kind] as unknown as { columns: string[]; read: RowReader<ImportRows[K]> };
  let parsed: ReturnType<typeof csvRecords>;
  try {
    parsed = csvRecords(text);
  } catch (err) {
    return { ok: false, kind, problems: [err instanceof Error ? err.message : String(err)] };
  }
  if (!parsed.records.length) return { ok: false, kind, problems: ['the file has no rows'] };
  const problems: string[] = [];
  const rows: ImportRows[K][] = [];
  parsed.records.forEach((rec, i) => {
    const f = new Fields(rec);
    const row = reader.read(f);
    // Row 1 is the header.
    for (const p of f.problems) problems.push(`row ${i + 2}: ${p}`);
    rows.push(row);
  });
  if (problems.length) return { ok: false, kind, problems: problems.slice(0, 50) };
  return { ok: true, kind, rows, dropped: parsed.header.filter((h) => !reader.columns.includes(h)) };
}

// Each pattern is linear: no nested repetition.
const PHONE = /(?<![\d.,])(?:\+?84|0)(?:[\s.-]?\d){8,9}(?![\d])/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const ADDRESS = /(địa chỉ|dia chi|đ\/c)[ \t]*:?[ \t]*[^\n]*/gi;

/** Removes phone numbers, e-mail addresses and "địa chỉ: …" lines from customer text. */
export function scrubText(text: string): string {
  return text.replace(EMAIL, '[email]').replace(PHONE, '[SĐT]').replace(ADDRESS, (_m, label: string) => `${label}: [địa chỉ]`);
}

function wholeNumber(v: string): number | null {
  const s = v.replace(/\s|đ|₫|vnd/gi, '');
  // Thousands separators: "1.500.000" or "1,500,000".
  const plain = /^-?\d{1,3}([.,]\d{3})+$/.test(s) ? s.replace(/[.,]/g, '') : s;
  if (!/^-?\d+$/.test(plain)) return null;
  const n = Number(plain);
  return Number.isSafeInteger(n) ? n : null;
}

function isoDate(v: string): string | null {
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  let y: number, mo: number, d: number;
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else {
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
    if (!m) return null;
    [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}
