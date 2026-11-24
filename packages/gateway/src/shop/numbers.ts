import type { Channel, DailyMetric, Product, ShopSettings } from './data.ts';

// The shop team's numbers (ADR 0006), from the formulas the CEO supplied.
// Models never compute these: tools hand them over ready-made.

export interface UnitEconomics {
  /** price − cost − price × fee − other costs, VND per unit. */
  profitBeforeAds: number;
  /** price / profitBeforeAds; null when nothing is left before ads. */
  breakevenRoas: number | null;
  /** breakevenRoas × targetRoasFactor. */
  targetRoas: number | null;
  /** (cost + other costs) / (1 − fee − minimum margin), rounded up to 1,000 VND. */
  floorPrice: number;
  /** True when ads cannot pay off at this price ("KHÔNG CHẠY ADS"). */
  noAds: boolean;
}

export function unitEconomics(p: Product, channel: Channel, s: ShopSettings, price = p.price): UnitEconomics {
  const fee = s.fees[channel];
  const profitBeforeAds = Math.round(price - p.cost - price * fee - p.otherCosts);
  const breakevenRoas = profitBeforeAds > 0 ? round(price / profitBeforeAds, 2) : null;
  const floorPrice = Math.ceil((p.cost + p.otherCosts) / (1 - fee - s.minMargin) / 1_000) * 1_000;
  return {
    profitBeforeAds,
    breakevenRoas,
    targetRoas: breakevenRoas === null ? null : round(breakevenRoas * s.targetRoasFactor, 2),
    floorPrice,
    noAds: breakevenRoas === null,
  };
}

export interface Summary {
  sku: string;
  channel: Channel;
  days: number;
  impressions: number;
  clicks: number;
  /** clicks / impressions, 4 places; null without impressions. */
  ctr: number | null;
  orders: number;
  /** orders / clicks, 4 places; null without clicks. */
  cvr: number | null;
  units: number;
  revenue: number;
  adSpend: number;
  /**
   * revenue − cost × units − revenue × fee − ads − shop vouchers − refunds −
   * other costs × units. Null when the SKU is not in the KB (no cost known).
   */
  profit: number | null;
  /** revenue / ad spend, 2 places; null without ad spend. */
  roas: number | null;
  breakevenRoas: number | null;
  cancelRate: number | null;
  returnRate: number | null;
  unknownProduct: boolean;
}

/** Sums metrics per SKU and channel, sorted by SKU then channel. */
export function summarize(rows: DailyMetric[], products: Map<string, Product>, s: ShopSettings): Summary[] {
  const groups = new Map<string, DailyMetric[]>();
  for (const r of rows) {
    const key = `${r.sku}\u0000${r.channel}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(r);
  }
  const out: Summary[] = [];
  for (const list of groups.values()) {
    const { sku, channel } = list[0];
    const sum = (f: (r: DailyMetric) => number) => list.reduce((n, r) => n + f(r), 0);
    const impressions = sum((r) => r.impressions);
    const clicks = sum((r) => r.clicks);
    const orders = sum((r) => r.orders);
    const units = sum((r) => r.units);
    const revenue = sum((r) => r.revenue);
    const adSpend = sum((r) => r.adSpend);
    const cancelled = sum((r) => r.cancelled);
    const returned = sum((r) => r.returned);
    const p = products.get(sku);
    const profit = p
      ? Math.round(revenue - p.cost * units - revenue * s.fees[channel] - adSpend - sum((r) => r.voucherCost) - sum((r) => r.refunds) - p.otherCosts * units)
      : null;
    out.push({
      sku,
      channel,
      days: new Set(list.map((r) => r.date)).size,
      impressions,
      clicks,
      ctr: impressions ? round(clicks / impressions, 4) : null,
      orders,
      cvr: clicks ? round(orders / clicks, 4) : null,
      units,
      revenue,
      adSpend,
      profit,
      roas: adSpend ? round(revenue / adSpend, 2) : null,
      breakevenRoas: p ? unitEconomics(p, channel, s).breakevenRoas : null,
      cancelRate: orders ? round(cancelled / orders, 4) : null,
      returnRate: orders ? round(returned / orders, 4) : null,
      unknownProduct: !p,
    });
  }
  return out.sort((a, b) => a.sku.localeCompare(b.sku) || a.channel.localeCompare(b.channel));
}

export function round(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

/** ISO date `days` before `date`. */
export function daysBefore(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}
