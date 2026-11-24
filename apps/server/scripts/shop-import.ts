// Imports the CEO's shop exports into DATA_DIR/shop.db (ADR 0006).
//
//   npm run shop:import -- <kind> <file.csv>     one file: products, policies, metrics, stock, competitors, reviews or chats
//   npm run shop:import -- <folder>              every <kind>.csv in the folder, products and policies first
//
// A file is all or nothing: one bad row and nothing from it is written. Phone
// numbers, e-mail addresses and addresses in customer text are removed here,
// before anything is stored. Safe while the server runs: the server reads the
// new data on its next tool call or monitor pass.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_DATA_DIR } from '../src/boot.ts';
import { IMPORT_KINDS, parseImport, type ImportKind } from '../src/shop/import.ts';
import { ShopStore } from '../src/shop/store.ts';

const USAGE = `usage: npm run shop:import -- <kind> <file.csv>
       npm run shop:import -- <folder>
kinds: ${IMPORT_KINDS.join(', ')}`;

function plan(args: string[]): [ImportKind, string][] {
  if (args.length === 2) {
    const [kind, file] = args;
    if (!(IMPORT_KINDS as readonly string[]).includes(kind)) throw new Error(`unknown kind "${kind}"\n${USAGE}`);
    return [[kind as ImportKind, resolve(file)]];
  }
  if (args.length === 1 && existsSync(args[0]) && statSync(args[0]).isDirectory()) {
    const found = IMPORT_KINDS.map((k) => [k, resolve(args[0], `${k}.csv`)] as [ImportKind, string]).filter(([, f]) => existsSync(f));
    if (!found.length) throw new Error(`no ${IMPORT_KINDS.map((k) => `${k}.csv`).join(', ')} in ${args[0]}`);
    return found;
  }
  throw new Error(USAGE);
}

function main(): number {
  let files: [ImportKind, string][];
  try {
    files = plan(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  const path = join(resolve(process.env.DATA_DIR || DEFAULT_DATA_DIR), 'shop.db');
  const store = ShopStore.open(path);
  let failed = 0;
  try {
    for (const [kind, file] of files) {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        failed++;
        console.error(`${kind}: cannot read ${file}: ${(err as Error).message}`);
        continue;
      }
      const parsed = parseImport(kind, text);
      if (!parsed.ok) {
        failed++;
        console.error(`${kind}: ${file} was NOT imported:\n${parsed.problems.map((p) => `  - ${p}`).join('\n')}`);
        continue;
      }
      store.apply(kind, parsed.rows as never);
      const dropped = parsed.dropped.length ? ` (ignored columns: ${parsed.dropped.join(', ')})` : '';
      console.log(`${kind}: imported ${parsed.rows.length} row(s) from ${file}${dropped}`);
    }
    console.log(`shop data: ${path}, ${store.products().length} product(s), latest metrics ${store.lastMetricsDate() ?? 'none'}`);
  } finally {
    store.close();
  }
  return failed ? 1 : 0;
}

process.exitCode = main();
