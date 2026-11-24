import {
  DEFAULT_SHOP_SETTINGS,
  type ChatMessage,
  type CompetitorPrice,
  type DailyMetric,
  type Policy,
  type Product,
  type Review,
  type ShopData,
  type ShopSettings,
  type StockLevel,
} from './data.ts';

/** Shop data held in memory: for tests and demos. The server uses its SQLite store. */
export class MemoryShopData implements ShopData {
  settings: ShopSettings;
  productList: Product[] = [];
  policyList: Policy[] = [];
  metricRows: DailyMetric[] = [];
  stockRows: StockLevel[] = [];
  competitorRows: CompetitorPrice[] = [];
  reviewRows: Review[] = [];
  chatRows: ChatMessage[] = [];

  constructor(settings: ShopSettings = DEFAULT_SHOP_SETTINGS) {
    this.settings = settings;
  }

  product(sku: string): Product | undefined {
    return this.productList.find((p) => p.sku.toLowerCase() === sku.toLowerCase());
  }
  products(): Product[] {
    return [...this.productList];
  }
  policies(): Policy[] {
    return [...this.policyList];
  }
  metrics(q: { from: string; to: string; sku?: string; channel?: DailyMetric['channel'] }): DailyMetric[] {
    return this.metricRows.filter((r) => r.date >= q.from && r.date <= q.to && (!q.sku || r.sku === q.sku) && (!q.channel || r.channel === q.channel));
  }
  lastMetricsDate(): string | null {
    return this.metricRows.reduce<string | null>((m, r) => (m === null || r.date > m ? r.date : m), null);
  }
  stock(): StockLevel[] {
    return [...this.stockRows];
  }
  competitors(q: { sku?: string; from?: string }): CompetitorPrice[] {
    return this.competitorRows.filter((r) => (!q.sku || r.sku === q.sku) && (!q.from || r.date >= q.from));
  }
  reviews(q: { from?: string; maxRating?: number; sku?: string }): Review[] {
    return this.reviewRows.filter((r) => (!q.from || r.date >= q.from) && (q.maxRating === undefined || r.rating <= q.maxRating) && (!q.sku || r.sku === q.sku));
  }
  review(id: string): Review | undefined {
    return this.reviewRows.find((r) => r.id === id);
  }
  chats(q: { conversationId?: string; channel?: ChatMessage['channel'] }): ChatMessage[] {
    return this.chatRows.filter((m) => (!q.conversationId || m.conversationId === q.conversationId) && (!q.channel || m.channel === q.channel));
  }
}
