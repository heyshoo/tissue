import { within } from "./again";

/** After a delete that failed. */
const AGAIN_MS = 10 * 60 * 1000;
/** As many keys as R2 takes in one call. */
const KEYS = 1000;

/** The earlier of two times, of which 0 is never. */
export const soonest = (a: number, b: number) => (a === 0 || b === 0 ? a + b : Math.min(a, b));

export const createUnwantedTable = (table: string) => `CREATE TABLE ${table} (object TEXT NOT NULL, since INTEGER NOT NULL);`;

/**
 * The objects in a bucket that no row of the board has, or not yet. A bucket is not part of the board's transactions, so a key is noted
 * here before its object can be there, leaves in the transaction that puts it into a row, and comes back, by a trigger, when the row goes.
 * Every object is thus named by a row or here, whatever stops in between. No key is ever used again, so none can become wanted.
 */
export class Unwanted {
  /** Not before this, as the bucket failed. */
  sweepAfter = 0;

  /** Objects stay for `seconds`. `limitMs` is for one delete. */
  constructor(private readonly sql: SqlStorage, private readonly bucket: () => R2Bucket, private readonly table: string, private readonly seconds: number, private readonly limitMs: () => number) {}

  note(object: string) {
    this.sql.exec(`INSERT INTO ${this.table} VALUES (?, unixepoch())`, object);
  }
  forget(object: string) {
    this.sql.exec(`DELETE FROM ${this.table} WHERE object = ?`, object);
  }

  /** When there is something for `sweep`, 0 for never. */
  sweepAt(): number {
    const oldest = this.sql.exec<{ since: number }>(`SELECT since FROM ${this.table} ORDER BY rowid LIMIT 1`).toArray()[0];
    return oldest ? Math.max((oldest.since + this.seconds) * 1000, this.sweepAfter) : 0;
  }

  /** Deletes the objects that are unwanted for long enough, or all of them. */
  async sweep(all = false) {
    for (;;) {
      const objects = this.sql.exec<{ object: string }>(`SELECT object FROM ${this.table} WHERE since <= unixepoch() - ? ORDER BY rowid LIMIT ?`, all ? -this.seconds : this.seconds, KEYS).toArray().map(({ object }) => object);
      if (objects.length === 0) return;
      await this.remove(objects);
      this.sql.exec(`DELETE FROM ${this.table} WHERE object IN (SELECT value FROM json_each(?))`, JSON.stringify(objects));
    }
  }

  /** Only from the bucket. */
  async remove(objects: string[]) {
    try {
      for (let i = 0; i < objects.length; i += KEYS) await within(this.limitMs(), this.bucket().delete(objects.slice(i, i + KEYS)));
    } catch (e) {
      this.sweepAfter = Date.now() + AGAIN_MS;
      throw e;
    }
  }
}
