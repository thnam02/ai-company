import { CHANNELS, DEFAULT_SHOP_SETTINGS, type ShopSettings } from '@ai-company/gateway';

/** A goal the scheduler opens at a local time (ADR 0006), e.g. the daily report at 08:00. */
export interface ShopSchedule {
  id: string;
  /** "HH:MM" in the shop's time zone. */
  at: string;
  /** Days of the week it runs, 0 = Sunday … 6 = Saturday. */
  days: number[];
  goal: string;
  budgetTokens: number;
}

/** Thresholds for the monitors: deterministic rules that open a goal when the numbers cross them. */
export interface MonitorSettings {
  enabled: boolean;
  /** Token budget of each goal a monitor opens. */
  budgetTokens: number;
  /** No new alert goal while this many are unfinished (open or planned): they wait their turn. */
  maxOpen: number;
  /** Days in a row with ROAS under break-even before an alert. */
  roasDays: number;
  /** Alert when the day's CTR is this share under the previous 7 days' CTR. */
  ctrDrop: number;
  /** Impressions a day (and in the 7 days before) needs before its CTR counts. */
  minImpressions: number;
  /** Alert when stock lasts fewer days than this at the last 7 days' sales. */
  stockDays: number;
  /** Alert when cancelled + returned orders over 7 days pass this share... */
  badOrderRate: number;
  /** ...of at least this many orders. */
  minOrders: number;
  /** Reviews with this many stars or fewer get a reply goal. */
  maxReviewRating: number;
  /** Alert when a competitor's price drops by more than this share (rows marked suspect are ignored). */
  competitorDrop: number;
  /** Data older than this many days (by the shop's date) raises no alerts. */
  maxDataAgeDays: number;
}

export const DEFAULT_MONITORS: MonitorSettings = {
  enabled: true,
  budgetTokens: 40_000,
  maxOpen: 5,
  roasDays: 3,
  ctrDrop: 0.3,
  minImpressions: 1_000,
  stockDays: 7,
  badOrderRate: 0.05,
  minOrders: 10,
  maxReviewRating: 2,
  competitorDrop: 0.1,
  maxDataAgeDays: 3,
};

/** The shop section of the company config: written by the CEO, never changed by an agent (invariant 10). */
export interface ShopConfig {
  settings: ShopSettings;
  /** IANA time zone the schedules and "today" use. */
  timezone: string;
  schedules: ShopSchedule[];
  monitors: MonitorSettings;
}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const share = (v: unknown) => typeof v === 'number' && v >= 0 && v < 1;
const whole = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const words = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim().length > 0);

function only(obj: Record<string, unknown>, where: string, keys: string[]): void {
  for (const key of Object.keys(obj)) if (!keys.includes(key)) throw new Error(`unknown ${where} field "${key}" (${keys.join(', ')})`);
}

function parseSettings(raw: unknown): ShopSettings {
  const s = structuredClone(DEFAULT_SHOP_SETTINGS);
  if (raw === undefined) return s;
  if (!isObject(raw)) throw new Error('shop.settings must be an object');
  only(raw, 'shop.settings', ['fees', 'minMargin', 'targetRoasFactor', 'maxDailyPriceChange', 'otherBrands', 'promisePhrases']);
  if (raw.fees !== undefined) {
    if (!isObject(raw.fees)) throw new Error('shop.settings.fees must be an object of channel → fee');
    only(raw.fees, 'shop.settings.fees', [...CHANNELS]);
    for (const [channel, fee] of Object.entries(raw.fees)) {
      if (!share(fee)) throw new Error(`shop.settings.fees.${channel} must be a share from 0 to under 1 (0.21 = 21%)`);
      s.fees[channel as keyof ShopSettings['fees']] = fee as number;
    }
  }
  for (const key of ['minMargin', 'maxDailyPriceChange'] as const) {
    if (raw[key] === undefined) continue;
    if (!share(raw[key])) throw new Error(`shop.settings.${key} must be a share from 0 to under 1`);
    s[key] = raw[key] as number;
  }
  if (raw.targetRoasFactor !== undefined) {
    if (typeof raw.targetRoasFactor !== 'number' || raw.targetRoasFactor < 1 || raw.targetRoasFactor > 10) throw new Error('shop.settings.targetRoasFactor must be from 1 to 10');
    s.targetRoasFactor = raw.targetRoasFactor;
  }
  for (const key of ['otherBrands', 'promisePhrases'] as const) {
    if (raw[key] === undefined) continue;
    if (!words(raw[key])) throw new Error(`shop.settings.${key} must be a list of words`);
    s[key] = (raw[key] as string[]).map((w) => w.trim());
  }
  if (Math.max(...Object.values(s.fees)) + s.minMargin >= 1) throw new Error('shop.settings: a fee plus minMargin must stay under 1');
  return s;
}

function parseSchedules(raw: unknown): ShopSchedule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('shop.schedules must be a list');
  const ids = new Set<string>();
  return raw.map((x, i) => {
    if (!isObject(x)) throw new Error(`shop.schedules[${i}] must be an object`);
    only(x, `shop.schedules[${i}]`, ['id', 'at', 'days', 'goal', 'budgetTokens']);
    if (typeof x.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(x.id)) throw new Error(`shop.schedules[${i}].id must be lowercase letters, digits and dashes`);
    if (ids.has(x.id)) throw new Error(`duplicate shop schedule id "${x.id}"`);
    ids.add(x.id);
    if (typeof x.at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(x.at)) throw new Error(`shop schedule "${x.id}": "at" must be "HH:MM"`);
    let days = [0, 1, 2, 3, 4, 5, 6];
    if (x.days !== undefined) {
      if (!Array.isArray(x.days) || !x.days.length || !x.days.every((d) => typeof d === 'string' && DAY_NAMES.includes(d))) {
        throw new Error(`shop schedule "${x.id}": "days" must list days of ${DAY_NAMES.join(', ')}`);
      }
      days = [...new Set(x.days.map((d) => DAY_NAMES.indexOf(d as string)))].sort();
    }
    if (typeof x.goal !== 'string' || !x.goal.trim() || x.goal.length > 2_000) throw new Error(`shop schedule "${x.id}": "goal" must be text of at most 2000 characters`);
    if (!whole(x.budgetTokens, 1_000, 10_000_000)) throw new Error(`shop schedule "${x.id}": "budgetTokens" must be a whole number from 1000`);
    return { id: x.id, at: x.at, days, goal: x.goal.trim(), budgetTokens: x.budgetTokens as number };
  });
}

const MONITOR_CHECKS: Record<Exclude<keyof MonitorSettings, 'enabled'>, (v: unknown) => boolean> = {
  budgetTokens: (v) => whole(v, 1_000, 10_000_000),
  maxOpen: (v) => whole(v, 1, 100),
  roasDays: (v) => whole(v, 1, 30),
  ctrDrop: (v) => share(v) && (v as number) > 0,
  minImpressions: (v) => whole(v, 0, 1_000_000_000),
  stockDays: (v) => whole(v, 1, 365),
  badOrderRate: (v) => share(v) && (v as number) > 0,
  minOrders: (v) => whole(v, 1, 1_000_000),
  maxReviewRating: (v) => whole(v, 1, 4),
  competitorDrop: (v) => share(v) && (v as number) > 0,
  maxDataAgeDays: (v) => whole(v, 0, 365),
};

function parseMonitors(raw: unknown): MonitorSettings {
  const m = { ...DEFAULT_MONITORS };
  if (raw === undefined) return m;
  if (raw === false) return { ...m, enabled: false };
  if (!isObject(raw)) throw new Error('shop.monitors must be an object, or false to turn them off');
  only(raw, 'shop.monitors', Object.keys(MONITOR_CHECKS));
  for (const [key, value] of Object.entries(raw)) {
    if (!MONITOR_CHECKS[key as keyof typeof MONITOR_CHECKS](value)) throw new Error(`shop.monitors.${key} is out of range`);
    (m as Record<string, unknown>)[key] = value;
  }
  return m;
}

/** Validates the optional "shop" section at boot. Bad config is an operator error, so this throws. */
export function parseShopConfig(raw: unknown): ShopConfig | null {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) throw new Error('"shop" must be an object');
  only(raw, 'shop', ['timezone', 'settings', 'schedules', 'monitors']);
  const timezone = raw.timezone ?? 'Asia/Ho_Chi_Minh';
  if (typeof timezone !== 'string') throw new Error('shop.timezone must be a time zone name');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new Error(`shop.timezone "${timezone}" is not a known time zone (e.g. "Asia/Ho_Chi_Minh")`);
  }
  return { settings: parseSettings(raw.settings), timezone, schedules: parseSchedules(raw.schedules), monitors: parseMonitors(raw.monitors) };
}
