import { createHash } from 'node:crypto';
import type { Goal, WorkflowEngine } from '@ai-company/core';
import { daysBefore, fmt, round, stockDays, unitEconomics, type Channel, type DailyMetric, type ShopData } from '@ai-company/gateway';
import type { MonitorSettings, ShopConfig } from './config.ts';

/**
 * The shop's schedules and monitors (ADR 0006): deterministic code that opens
 * goals, never an agent. A schedule opens its goal once per local day at its
 * time; a monitor opens one when the imported numbers cross a CEO threshold.
 *
 * What was opened is read back from the event log, not kept anywhere else:
 * every goal ends with a tag line ("[shop-schedule daily-report 2026-11-24]",
 * "[shop-alert ctr_drop DCJZ2040/shopee 2026-11-23]"), and a goal whose tag is
 * already in the log is never opened again, even after a crash or a restart.
 */

export interface GoalRequest {
  kind: 'schedule' | 'alert';
  /** For alerts, the rule and its subject: one unfinished goal per pair at a time. */
  rule: string;
  subject: string;
  date: string;
  text: string;
  budgetTokens: number;
}

export interface LocalTime {
  date: string;
  time: string;
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function localTime(now: Date, timezone: string): LocalTime {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, weekday: WEEKDAYS.indexOf(parts.weekday) };
}

/** A tag word: competitor names may hold spaces or brackets. A long one keeps a hash, so two names never share a tag. */
const word = (s: string) => {
  const w = s.replace(/[\s\[\]]+/g, '_') || '_';
  return w.length <= 60 ? w : `${w.slice(0, 50)}~${createHash('sha256').update(s).digest('hex').slice(0, 9)}`;
};
/** Imported names in goal text: one line, short. Goals are read by the orchestrator. */
const name = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 40);
const pct = (n: number) => `${round(n * 100, 1)}%`;

export function tagOf(r: Pick<GoalRequest, 'kind' | 'rule' | 'subject' | 'date'>): string {
  return r.kind === 'schedule' ? `[shop-schedule ${word(r.rule)} ${r.date}]` : `[shop-alert ${word(r.rule)} ${word(r.subject)} ${r.date}]`;
}

const TAG = /\n\[shop-(schedule|alert) (\S+)(?: (\S+))? (\d{4}-\d{2}-\d{2})\]$/;

function parseTag(text: string): { kind: 'schedule' | 'alert'; rule: string; subject: string; date: string } | null {
  const m = TAG.exec(text);
  if (!m) return null;
  return m[1] === 'schedule' ? { kind: 'schedule', rule: m[2], subject: '', date: m[4] } : { kind: 'alert', rule: m[2], subject: m[3] ?? '', date: m[4] };
}

/** Schedules whose time has come today (local time). */
export function dueSchedules(config: ShopConfig, now: Date): GoalRequest[] {
  const t = localTime(now, config.timezone);
  return config.schedules
    .filter((s) => s.days.includes(t.weekday) && t.time >= s.at)
    .map((s) => ({ kind: 'schedule', rule: s.id, subject: '', date: t.date, text: s.goal, budgetTokens: s.budgetTokens }));
}

/** The monitors: each rule reads the imported numbers and says what crossed a threshold. Numbers come from code. */
export function monitorAlerts(data: ShopData, m: MonitorSettings, today: string): GoalRequest[] {
  if (!m.enabled) return [];
  const out: GoalRequest[] = [];
  const alert = (rule: string, subject: string, date: string, text: string) => out.push({ kind: 'alert', rule, subject, date, text, budgetTokens: m.budgetTokens });
  const fresh = daysBefore(today, m.maxDataAgeDays);
  const day = data.lastMetricsDate();

  if (day && day >= fresh) {
    const latest = data.metrics({ from: day, to: day });
    const pairs = new Map<string, { sku: string; channel: Channel }>();
    for (const r of latest) pairs.set(`${r.sku.toUpperCase()}/${r.channel}`, { sku: r.sku, channel: r.channel });

    for (const { sku, channel } of pairs.values()) {
      const p = data.product(sku);
      const rows = (from: string, to: string) => data.metrics({ from, to, sku, channel });
      const subject = `${sku}/${channel}`;

      // ROAS under break-even for roasDays days in a row (or ads on a SKU that should not run ads).
      if (p) {
        const be = unitEconomics(p, channel, data.settings).breakevenRoas;
        const run = rows(daysBefore(day, m.roasDays - 1), day);
        const byDay = new Map<string, DailyMetric>(run.map((r) => [r.date, r]));
        const days = Array.from({ length: m.roasDays }, (_, i) => byDay.get(daysBefore(day, i)));
        if (days.every((r) => r && r.adSpend > 0 && (be === null || r.revenue / r.adSpend < be))) {
          const list = days.map((r) => `${r!.date}: ${round(r!.revenue / r!.adSpend, 2)}`).reverse().join('; ');
          alert(
            'roas_low',
            subject,
            day,
            be === null
              ? `${sku} trên ${channel} đang chạy ads ${m.roasDays} ngày liền dù giá hiện tại không còn lãi trước ads (KHÔNG CHẠY ADS). ROAS: ${list}. Phân tích và đề xuất cho CEO: tạm dừng ads, sửa giá hoặc nội dung.`
              : `ROAS của ${sku} trên ${channel} dưới mức hòa vốn ${be} trong ${m.roasDays} ngày liền (${list}). Phân tích nguyên nhân và đề xuất điều chỉnh (giá, nội dung hoặc tạm dừng ads) để CEO duyệt.`,
          );
        }
      }

      // CTR down more than ctrDrop against the 7 days before.
      const today1 = latest.filter((r) => r.sku === sku && r.channel === channel);
      const imps = today1.reduce((n, r) => n + r.impressions, 0);
      const clicks = today1.reduce((n, r) => n + r.clicks, 0);
      const week = rows(daysBefore(day, 7), daysBefore(day, 1));
      const weekImps = week.reduce((n, r) => n + r.impressions, 0);
      const weekCtr = weekImps ? week.reduce((n, r) => n + r.clicks, 0) / weekImps : 0;
      if (imps >= m.minImpressions && weekImps >= m.minImpressions && weekCtr > 0 && clicks / imps < weekCtr * (1 - m.ctrDrop)) {
        const ctr = clicks / imps;
        alert(
          'ctr_drop',
          subject,
          day,
          `CTR của ${sku} trên ${channel} ngày ${day} là ${pct(ctr)}, giảm ${pct(1 - ctr / weekCtr)} so với 7 ngày trước (${pct(weekCtr)}). Tìm nguyên nhân và đề xuất sửa tiêu đề, ảnh bìa hoặc nội dung để CEO duyệt.`,
        );
      }

      // Cancelled and returned orders over 7 days.
      const seven = rows(daysBefore(day, 6), day);
      const orders = seven.reduce((n, r) => n + r.orders, 0);
      const cancelled = seven.reduce((n, r) => n + r.cancelled, 0);
      const returned = seven.reduce((n, r) => n + r.returned, 0);
      if (orders >= m.minOrders && (cancelled + returned) / orders > m.badOrderRate) {
        alert(
          'bad_orders',
          subject,
          day,
          `Tỉ lệ hủy và hoàn của ${sku} trên ${channel} trong 7 ngày đến ${day} là ${pct((cancelled + returned) / orders)} (${cancelled} hủy, ${returned} hoàn trên ${orders} đơn), trên ngưỡng ${pct(m.badOrderRate)}. Tìm nguyên nhân trong đánh giá và chat, đề xuất cách sửa.`,
        );
      }
    }

    // Stock that runs out within stockDays at the last 7 days' sales.
    for (const s of stockDays(data, day)) {
      if (s.days === null || s.days >= m.stockDays) continue;
      alert('low_stock', s.sku, day, `${s.sku} còn ${s.stock} sản phẩm, chỉ đủ bán khoảng ${s.days} ngày (trung bình ${s.perDay}/ngày trong 7 ngày). Báo CEO để nhập hàng, và không đề xuất đẩy ads hay giảm giá cho mã này đến khi có hàng.`);
    }
  }

  // New low-star reviews: one goal per review.
  for (const r of data.reviews({ from: fresh, maxRating: m.maxReviewRating })) {
    alert('bad_review', r.id, r.date, `Đánh giá ${r.rating}★ mới (review_id ${r.id}) cho ${r.sku} trên ${r.channel}, ngày ${r.date}. Đọc đánh giá bằng shop.reviews, soạn trả lời (shop.propose_review_reply) để CEO duyệt, và nêu nguyên nhân nếu thấy.`);
  }

  // A competitor's price drop, ignoring rows the import marked suspect.
  const bySeller = new Map<string, ReturnType<ShopData['competitors']>>();
  for (const c of data.competitors({ from: daysBefore(today, m.maxDataAgeDays + 30) })) {
    if (c.suspect) continue;
    const key = `${c.sku.toUpperCase()}\n${c.competitor}`;
    bySeller.set(key, [...(bySeller.get(key) ?? []), c]);
  }
  for (const rows of bySeller.values()) {
    rows.sort((a, b) => a.date.localeCompare(b.date));
    const [prev, last] = rows.slice(-2);
    if (!last || !prev || last.date < fresh || !(last.price < prev.price * (1 - m.competitorDrop))) continue;
    alert(
      'competitor_drop',
      `${last.sku}/${last.competitor}`,
      last.date,
      `Đối thủ "${name(last.competitor)}" hạ giá ${last.sku} từ ${fmt(prev.price)} (${prev.date}) xuống ${fmt(last.price)} (${last.date}), giảm ${pct(1 - last.price / prev.price)}. Phân tích và, nếu cần, đề xuất giá mới (không dưới giá sàn) để CEO duyệt.`,
    );
  }
  return out;
}

const UNFINISHED: readonly Goal['status'][] = ['open', 'planned', 'escalated'];

/**
 * Which requests to open now, given the goals in the log: never a tag that is
 * already there; for alerts, nothing while a goal for the same rule and
 * subject is unfinished, and at most `maxOpen` unfinished alert goals.
 */
export function goalsToOpen(goals: Goal[], requests: GoalRequest[], m: MonitorSettings): { open: GoalRequest[]; waiting: number } {
  const tags = new Set<string>();
  const busy = new Set<string>();
  let openAlerts = 0;
  for (const g of goals) {
    const tag = parseTag(g.text);
    if (!tag) continue;
    tags.add(tagOf(tag));
    if (tag.kind === 'alert' && UNFINISHED.includes(g.status)) {
      busy.add(`${tag.rule} ${tag.subject}`);
      openAlerts++;
    }
  }
  const open: GoalRequest[] = [];
  let waiting = 0;
  for (const r of requests) {
    const tag = tagOf(r);
    if (tags.has(tag)) continue;
    if (r.kind === 'alert') {
      const key = `${word(r.rule)} ${word(r.subject)}`;
      if (busy.has(key)) continue;
      if (openAlerts >= m.maxOpen) {
        waiting++;
        continue;
      }
      busy.add(key);
      openAlerts++;
    }
    tags.add(tag);
    open.push(r);
  }
  return { open, waiting };
}

export interface ShopTimerOptions {
  /** The server's command queue: goals are opened inside it, after the log is durable. */
  run: <T>(fn: () => T) => Promise<T>;
  engine: WorkflowEngine;
  data: ShopData;
  config: ShopConfig;
  log?: (m: string) => void;
  now?: () => Date;
  intervalMs?: number;
}

export interface ShopTimer {
  /** One pass: read the data, then open the due goals. Returns the goals opened. */
  tick(): Promise<Goal[]>;
  stop(): void;
}

export function startShopTimer(o: ShopTimerOptions): ShopTimer {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  let lastWaiting = 0;
  const tick = async (): Promise<Goal[]> => {
    const at = now();
    // Read the data outside the queue: a slow or failing read (an import holds
    // the lock) must not stall or crash the server's commands.
    let requests: GoalRequest[];
    try {
      requests = [...dueSchedules(o.config, at), ...monitorAlerts(o.data, o.config.monitors, localTime(at, o.config.timezone).date)];
    } catch (err) {
      log(`shop monitors could not read the data: ${(err as Error).message}`);
      return [];
    }
    const { opened, waiting } = await o.run(() => {
      // The kill switch stops new work too; due goals open after the CEO resumes.
      if (o.engine.isCompanyPaused()) return { opened: [] as Goal[], waiting: 0 };
      const plan = goalsToOpen(o.engine.listGoals(), requests, o.config.monitors);
      const opened: Goal[] = [];
      for (const r of plan.open) {
        const created = o.engine.createGoal(`${r.text}\n${tagOf(r)}`, r.budgetTokens);
        if (created.ok) opened.push(created.value);
        else log(`shop could not open ${tagOf(r)}: ${created.error}`);
      }
      return { opened, waiting: plan.waiting };
    });
    for (const g of opened) log(`shop opened goal ${g.id}: ${g.text.slice(g.text.lastIndexOf('\n') + 1)}`);
    if (waiting && waiting !== lastWaiting) log(`shop monitors: ${waiting} alert(s) wait until fewer than ${o.config.monitors.maxOpen} alert goals are unfinished`);
    lastWaiting = waiting;
    return opened;
  };
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    tick()
      .catch(() => {
        // A store failure is already fatal through the command queue.
      })
      .finally(() => {
        busy = false;
      });
  }, o.intervalMs ?? 60_000);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
