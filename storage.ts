import type { Kv, Storage } from "./vendor/reference.mjs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import {
  GatewayLedger,
  DurableGatewayLockManager,
} from "./vendor/reference.mjs";

// Le SDK attend des transactions KV asynchrones. Une connexion dédiée et une
// file de transactions empêchent une lecture de voir une écriture non validée.
function ledgerStorage(file: string) {
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  );
  const read = db.prepare("SELECT v FROM kv WHERE k=?");
  const put = db.prepare("INSERT OR REPLACE INTO kv VALUES (?,?)");
  const del = db.prepare("DELETE FROM kv WHERE k=?");
  const scan = db.prepare(
    "SELECT k,v FROM kv WHERE k>=? AND k<? ORDER BY k LIMIT ?",
  );
  const kv: Kv = {
    get(k) {
      const row = read.get(k);
      return row && JSON.parse(String(row.v));
    },
    put(k, v) {
      put.run(k, JSON.stringify(v));
    },
    delete(k) {
      return !!del.run(k).changes;
    },
    list({ prefix = "", start = "", end, limit = 2147483647 } = {}) {
      const rows = scan.all(
        start > prefix ? start : prefix,
        end ?? prefix + "\u{10ffff}",
        limit,
      ) as { k: string; v: string }[];
      return new Map(
        rows
          .filter((r) => r.k.startsWith(prefix))
          .map((r) => [r.k, JSON.parse(r.v)]),
      );
    },
  };
  let tail: Promise<unknown> = Promise.resolve();
  function enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  }
  const store: Storage = {
    get: (k) => enqueue(() => kv.get(k)),
    put: (k, v) => enqueue(() => kv.put(k, v)),
    delete: (k) => enqueue(() => kv.delete(k)),
    list: (opts) => enqueue(() => kv.list(opts)),
    transaction: (fn) =>
      enqueue(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = await fn(kv);
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }),
  };
  return { store, close: () => db.close() };
}

export function openStorage(folder: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(folder, "merchant.sqlite"));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS routes(id TEXT PRIMARY KEY,name TEXT NOT NULL,upstream TEXT NOT NULL,
      amount TEXT NOT NULL,payTo TEXT NOT NULL,credential TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sales(txid TEXT PRIMARY KEY, routeId TEXT NOT NULL, amount TEXT NOT NULL,
      payTo TEXT NOT NULL, outputIndex INTEGER NOT NULL, identifier TEXT, created TEXT NOT NULL,
      status TEXT NOT NULL, upstreamStatus INTEGER, result TEXT);
    CREATE TABLE IF NOT EXISTS simTx(id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS simCoins(txid TEXT PRIMARY KEY,address TEXT NOT NULL,amount TEXT NOT NULL,script TEXT NOT NULL,spent INTEGER DEFAULT 0);`);
  const kv = ledgerStorage(join(folder, "protocol.sqlite"));
  const ledger = new GatewayLedger(kv.store);
  return {
    db,
    ledger,
    lockManager: new DurableGatewayLockManager(ledger, 90_000),
    close() {
      db.close();
      kv.close();
    },
  };
}
