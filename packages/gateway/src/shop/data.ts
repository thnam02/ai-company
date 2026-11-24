// The shop team's data (ADR 0006): what the read tools, the proposal tools
// and the shop checks may know. The server keeps it in DATA_DIR/shop.db,
// filled only by the CEO's imports; agents read it through tools and can
// never write it. No customer name, phone or address is ever stored.

export type Channel = 'shopee' | 'tiktok';
export const CHANNELS: readonly Channel[] = ['shopee', 'tiktok'];

/** One row of the product knowledge base: the only source of specs, compatibility and policy. */
export interface Product {
  sku: string;
  name: string;
  /** "máy" (a tool) or "phụ kiện" (an accessory). */
  kind: string;
  /** Specs as the CEO wrote them, e.g. "20V; 45Nm; đầu kẹp 13mm; 2 pin 2.0Ah". */
  specs: string;
  /** SKUs or standards this product works with. */
  compatible: string[];
  /** Other tool brands this product is officially compatible with ("Makita" for a Makita-fit battery). */
  compatibleBrands: string[];
  warrantyMonths: number;
  inBox: string;
  /** Unit cost (giá vốn), VND. */
  cost: number;
  /** Current selling price, VND. */
  price: number;
  /** Packaging and shop-paid vouchers per unit, VND. */
  otherCosts: number;
  /** The week's approved price band, VND; 0 when none was set. */
  bandMin: number;
  bandMax: number;
}

/** A shop policy (warranty, returns, shipping) in the CEO's words. */
export interface Policy {
  topic: string;
  text: string;
}

/** One SKU on one channel on one day, as exported from Seller Center. */
export interface DailyMetric {
  date: string;
  channel: Channel;
  sku: string;
  impressions: number;
  clicks: number;
  orders: number;
  units: number;
  /** Revenue of the day's orders, VND. */
  revenue: number;
  adSpend: number;
  /** Shop-paid vouchers, VND. */
  voucherCost: number;
  cancelled: number;
  returned: number;
  /** Money refunded for returns, VND. */
  refunds: number;
}

export interface StockLevel {
  date: string;
  sku: string;
  stock: number;
}

export interface CompetitorPrice {
  date: string;
  sku: string;
  competitor: string;
  title: string;
  price: number;
  rating: number | null;
  sold: number | null;
  /** Set by the import: a price cut over 50% or sales up 10× in a day. Never used in averages. */
  suspect: boolean;
}

export interface Review {
  id: string;
  date: string;
  channel: Channel;
  orderId: string;
  sku: string;
  rating: number;
  /** Phone numbers and e-mail addresses removed at import. */
  text: string;
}

export interface ChatMessage {
  conversationId: string;
  time: string;
  channel: Channel;
  from: 'customer' | 'shop';
  sku: string;
  orderId: string;
  /** Phone numbers and e-mail addresses removed at import. */
  text: string;
}

/** Fees and margins from the CEO's config. */
export interface ShopSettings {
  /** Total platform fee as a share of the price (payment, service, tax), per channel. */
  fees: Record<Channel, number>;
  /** Smallest margin the floor price keeps, as a share of the price. */
  minMargin: number;
  /** Target ROAS = break-even ROAS × this. */
  targetRoasFactor: number;
  /** Largest price change per day per SKU, as a share of the current price. */
  maxDailyPriceChange: number;
  /** Tool brands that are not ours; a proposal may name one only if the KB says the product fits it. */
  otherBrands: string[];
  /** Phrases that promise something (discounts, gifts, refunds); allowed only when a KB policy says the same. */
  promisePhrases: string[];
}

export const DEFAULT_SHOP_SETTINGS: ShopSettings = {
  fees: { shopee: 0.21, tiktok: 0.25 },
  minMargin: 0.05,
  targetRoasFactor: 1.2,
  maxDailyPriceChange: 0.05,
  otherBrands: ['Makita', 'Bosch', 'DeWalt', 'Milwaukee', 'Hitachi', 'HiKOKI', 'Stanley', 'Black+Decker', 'Ryobi', 'Total', 'Ingco', 'Worx', 'Metabo', 'Festool'],
  promisePhrases: ['giảm giá', 'tặng', 'quà', 'hoàn tiền', 'miễn phí', 'freeship', 'đổi mới', 'trọn đời', '1 đổi 1', 'bảo hành vĩnh viễn'],
};

/** Read access to the shop data, for tools and checks. */
export interface ShopData {
  settings: ShopSettings;
  product(sku: string): Product | undefined;
  products(): Product[];
  policies(): Policy[];
  /** Rows with from ≤ date ≤ to (ISO dates), optionally for one SKU and channel. */
  metrics(query: { from: string; to: string; sku?: string; channel?: Channel }): DailyMetric[];
  /** The latest metrics date, or null before the first import. */
  lastMetricsDate(): string | null;
  stock(): StockLevel[];
  competitors(query: { sku?: string; from?: string }): CompetitorPrice[];
  reviews(query: { from?: string; maxRating?: number; sku?: string }): Review[];
  review(id: string): Review | undefined;
  chats(query: { conversationId?: string; channel?: Channel }): ChatMessage[];
}
