// Counts what Cloudflare bills a board for: the rows that its SQLite reads and writes, statement by statement.
import { runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";
import { stub } from "./helpers";

type Cursor = { rowsRead: number; rowsWritten: number };
export type Rows = { read: number; written: number; by: Record<string, { times: number; read: number; written: number }> };

/**
 * All that the object of `board` does in SQLite until `take`, which says it and begins anew. A row of `storage.kv` and an alarm are
 * billed as one row each, and no cursor tells of them.
 */
export async function countRows(board: string) {
  let seen: { what: string; cursor: Cursor }[] = [];
  const note = (what: string, cursor: Cursor) => void seen.push({ what, cursor });
  const { spies } = await runInDurableObject(stub(board), (_, { storage }) => {
    const proto = Object.getPrototypeOf(storage.sql) as SqlStorage, exec = proto.exec, kv = Object.getPrototypeOf(storage.kv) as SyncKvStorage, { put, delete: remove, get } = kv;
    const ours = { sql: storage.sql, kv: storage.kv }, all = Object.getPrototypeOf(storage) as DurableObjectStorage, { setAlarm } = all;
    const one = (written: number) => ({ rowsRead: written ? 0 : 1, rowsWritten: written });
    return { spies: [
      vi.spyOn(proto, "exec").mockImplementation(function (this: SqlStorage, query: string, ...values: any[]) {
        const cursor = exec.call(this, query, ...values);
        if (this === ours.sql) note(query.replace(/\s+/g, " ").trim(), cursor);
        return cursor;
      } as typeof exec),
      vi.spyOn(kv, "put").mockImplementation(function (this: SyncKvStorage, key: string, value: unknown) { if (this === ours.kv) note("kv.put", one(1)); return put.call(this, key, value); }),
      vi.spyOn(kv, "delete").mockImplementation(function (this: SyncKvStorage, key: string) { const had = remove.call(this, key); if (this === ours.kv) note("kv.delete", one(had ? 1 : 0)); return had; }),
      vi.spyOn(kv, "get").mockImplementation(function (this: SyncKvStorage, key: string) { if (this === ours.kv) note("kv.get", one(0)); return get.call(this, key); } as typeof get),
      vi.spyOn(all, "setAlarm").mockImplementation(function (this: DurableObjectStorage, ...args: Parameters<typeof setAlarm>) { if (this.sql === ours.sql) note("setAlarm", one(1)); return setAlarm.apply(this, args); }),
    ] };
  });
  return {
    take: (): Promise<Rows> => runInDurableObject(stub(board), () => {
      const out: Rows = { read: 0, written: 0, by: {} };
      for (const { what, cursor } of seen) {
        const row = (out.by[what] ??= { times: 0, read: 0, written: 0 });
        row.times++;
        for (const [to, n] of [["read", cursor.rowsRead], ["written", cursor.rowsWritten]] as const) out[to] += n, row[to] += n;
      }
      seen = [];
      return out;
    }),
    stop: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

/** The statements that write, those with most rows first. */
export const writers = ({ by }: Rows) => Object.entries(by).filter(([, r]) => r.written > 0).sort((a, b) => b[1].written - a[1].written).map(([what, r]) => `${String(r.written).padStart(6)} in ${r.times}: ${what.slice(0, 130)}`);
export const readers = ({ by }: Rows) => Object.entries(by).filter(([, r]) => r.read > 0).sort((a, b) => b[1].read - a[1].read).map(([what, r]) => `${String(r.read).padStart(6)} in ${r.times}: ${what.slice(0, 130)}`);
