import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import {
  DEFAULT_SHOP_SETTINGS,
  type Channel,
  type ChatMessage,
  type CompetitorPrice,
  type DailyMetric,
  type Policy,
  type Product,
  type Review,
  type ShopData,
  type ShopSettings,
  type StockLevel,
} from '@ai-company/gateway';
import type { ImportKind, ImportRows } from './import.ts';

/**
 * The shop's data (ADR 0006) in DATA_DIR/shop.db, outside the workspace, so
 * agents can read it only through tools and never change it. Imports by the
 * CEO write it; the server only reads it. The scheduler and the monitors
 * keep no state here: what they opened is in the event log (scheduler.ts).
 * Several processes may open it (the import script while the server runs):
 * WAL with a busy timeout, no exclusive lock.
 */
export class ShopStore implements ShopData {
  readonly settings: ShopSettings;
  private readonly db: Database.Database;

  private constructor(db: Database.Database, settings: ShopSettings) {
    this.db = db;
    this.settings = settings;
  }

  static open(path: string, settings: ShopSettings = DEFAULT_SHOP_SETTINGS): ShopStore {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new Database(path, { timeout: 10_000 });
    try {
      db.pragma('journal_mode = WAL');
      db.exec(`
        CREATE TABLE IF NOT EXISTS products (sku TEXT PRIMARY KEY COLLATE NOCASE, data TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS policies (topic TEXT PRIMARY KEY, text TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS metrics (date TEXT NOT NULL, channel TEXT NOT NULL, sku TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (date, channel, sku)) STRICT;
        CREATE TABLE IF NOT EXISTS stock (date TEXT NOT NULL, sku TEXT NOT NULL, stock INTEGER NOT NULL, PRIMARY KEY (date, sku)) STRICT;
        CREATE TABLE IF NOT EXISTS competitors (date TEXT NOT NULL, sku TEXT NOT NULL, competitor TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (date, sku, competitor)) STRICT;
        CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, date TEXT NOT NULL, data TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS chats (conversation_id TEXT NOT NULL, time TEXT NOT NULL, sender TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (conversation_id, time, sender)) STRICT;
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `);
      return new ShopStore(db, settings);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  /** Writes one import in one transaction. The KB and the policies are replaced; dated data is merged by key. */
  apply<K extends ImportKind>(kind: K, rows: ImportRows[K][]): number {
    const tx = this.db.transaction(() => {
      switch (kind) {
        case 'products': {
          this.db.exec('DELETE FROM products');
          const put = this.db.prepare('INSERT INTO products (sku, data) VALUES (?, ?)');
          for (const p of rows as Product[]) put.run(p.sku, JSON.stringify(p));
          break;
        }
        case 'policies': {
          this.db.exec('DELETE FROM policies');
          const put = this.db.prepare('INSERT INTO policies (topic, text) VALUES (?, ?)');
          for (const p of rows as Policy[]) put.run(p.topic, p.text);
          break;
        }
        case 'metrics': {
          const put = this.db.prepare('INSERT OR REPLACE INTO metrics (date, channel, sku, data) VALUES (?, ?, ?, ?)');
          for (const m of rows as DailyMetric[]) put.run(m.date, m.channel, m.sku, JSON.stringify(m));
          break;
        }
        case 'stock': {
          const put = this.db.prepare('INSERT OR REPLACE INTO stock (date, sku, stock) VALUES (?, ?, ?)');
          for (const s of rows as StockLevel[]) put.run(s.date, s.sku, s.stock);
          break;
        }
        case 'competitors': {
          const put = this.db.prepare('INSERT OR REPLACE INTO competitors (date, sku, competitor, data) VALUES (?, ?, ?, ?)');
          const before = this.db.prepare('SELECT data FROM competitors WHERE sku = ? AND competitor = ? AND date < ? ORDER BY date DESC LIMIT 1');
          const sorted = [...(rows as Omit<CompetitorPrice, 'suspect'>[])].sort((a, b) => a.date.localeCompare(b.date));
          for (const c of sorted) {
            const prevRow = before.get(c.sku, c.competitor, c.date) as { data: string } | undefined;
            const prev = prevRow ? (JSON.parse(prevRow.data) as CompetitorPrice) : null;
            // A price cut over 50%, or sales up more than 10× since the last look: never used in averages.
            const suspect = !!prev && (c.price < prev.price * 0.5 || (prev.sold !== null && prev.sold > 0 && c.sold !== null && c.sold > prev.sold * 10));
            put.run(c.date, c.sku, c.competitor, JSON.stringify({ ...c, suspect }));
          }
          break;
        }
        case 'reviews': {
          const put = this.db.prepare('INSERT OR REPLACE INTO reviews (id, date, data) VALUES (?, ?, ?)');
          for (const r of rows as Review[]) put.run(r.id, r.date, JSON.stringify(r));
          break;
        }
        case 'chats': {
          const put = this.db.prepare('INSERT OR REPLACE INTO chats (conversation_id, time, sender, data) VALUES (?, ?, ?, ?)');
          for (const m of rows as ChatMessage[]) put.run(m.conversationId, m.time, m.from, JSON.stringify(m));
          break;
        }
      }
      this.db.prepare(`INSERT INTO meta (key, value) VALUES ('version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`).run();
    });
    tx();
    return rows.length;
  }

  /** Goes up by one on every import: the monitors run again when it changes. */
  dataVersion(): number {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = 'version'`).get() as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }

  product(sku: string): Product | undefined {
    const row = this.db.prepare('SELECT data FROM products WHERE sku = ?').get(sku) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  products(): Product[] {
    return this.json<Product>('SELECT data FROM products ORDER BY sku');
  }
  policies(): Policy[] {
    return this.db.prepare('SELECT topic, text FROM policies ORDER BY topic').all() as Policy[];
  }
  metrics(q: { from: string; to: string; sku?: string; channel?: Channel }): DailyMetric[] {
    return this.json<DailyMetric>(
      `SELECT data FROM metrics WHERE date >= ? AND date <= ?${q.sku ? ' AND sku = ? COLLATE NOCASE' : ''}${q.channel ? ' AND channel = ?' : ''} ORDER BY date, sku, channel`,
      q.from,
      q.to,
      ...(q.sku ? [q.sku] : []),
      ...(q.channel ? [q.channel] : []),
    );
  }
  lastMetricsDate(): string | null {
    const row = this.db.prepare('SELECT MAX(date) AS d FROM metrics').get() as { d: string | null };
    return row.d;
  }
  stock(): StockLevel[] {
    return this.db.prepare('SELECT date, sku, stock FROM stock ORDER BY date, sku').all() as StockLevel[];
  }
  competitors(q: { sku?: string; from?: string }): CompetitorPrice[] {
    return this.json<CompetitorPrice>(
      `SELECT data FROM competitors WHERE 1 = 1${q.sku ? ' AND sku = ? COLLATE NOCASE' : ''}${q.from ? ' AND date >= ?' : ''} ORDER BY date, sku, competitor`,
      ...(q.sku ? [q.sku] : []),
      ...(q.from ? [q.from] : []),
    );
  }
  reviews(q: { from?: string; maxRating?: number; sku?: string }): Review[] {
    const rows = this.json<Review>(`SELECT data FROM reviews WHERE 1 = 1${q.from ? ' AND date >= ?' : ''} ORDER BY date, id`, ...(q.from ? [q.from] : []));
    return rows.filter((r) => (q.maxRating === undefined || r.rating <= q.maxRating) && (!q.sku || r.sku.toLowerCase() === q.sku.toLowerCase()));
  }
  review(id: string): Review | undefined {
    const row = this.db.prepare('SELECT data FROM reviews WHERE id = ?').get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  chats(q: { conversationId?: string; channel?: Channel }): ChatMessage[] {
    const rows = this.json<ChatMessage>(
      `SELECT data FROM chats WHERE 1 = 1${q.conversationId ? ' AND conversation_id = ?' : ''} ORDER BY conversation_id, time`,
      ...(q.conversationId ? [q.conversationId] : []),
    );
    return q.channel ? rows.filter((m) => m.channel === q.channel) : rows;
  }

  private json<T>(sql: string, ...params: unknown[]): T[] {
    return (this.db.prepare(sql).all(...params) as { data: string }[]).map((r) => JSON.parse(r.data) as T);
  }
}
