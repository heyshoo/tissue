import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { DIR, FileError, Files, MAX_FILE_BYTES } from "../src/files";
import { newBoard, stub } from "./helpers";

const MB = 1024 * 1024;
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 11)) & 255);
const errno = (work: () => unknown) => {
  try {
    work();
  } catch (e) {
    if (e instanceof FileError) return e.errno;
    throw e;
  }
  return 0;
};
/** Runs with the disk of a fresh board, inside its object. */
const onDisk = async (work: (files: Files, state: DurableObjectState) => void) =>
  runInDurableObject(stub(await newBoard()), (_, state) => work(new Files(state.storage.sql, [["A.ttf", new Uint8Array([1, 2, 3]).buffer]]), state));

it("keeps bytes across the edges of parts, whole and in pieces", () => onDisk((files) => {
  for (const n of [0, 1, MB - 1, MB, MB + 1, 3 * MB + 5]) {
    const bytes = pattern(n);
    files.write("/f", bytes, 1);
    const entry = files.file("/f");
    expect(entry.size).toBe(n);
    expect(files.read(entry)).toEqual(bytes);
    for (const [at, length] of [[MB - 3, 6], [MB, 1], [2 * MB - 1, MB + 2], [n - 1, 9], [n + 5, 5], [0, n]] as const) {
      const from = Math.max(at, 0);
      expect(files.read(entry, from, length)).toEqual(bytes.slice(from, from + length));
    }
  }
}));

it("a view into larger memory is stored without its surroundings", () => onDisk((files) => {
  const memory = pattern(100);
  files.write("/v", memory.subarray(10, 20), 1);
  memory.fill(0);
  expect(files.read(files.file("/v"))).toEqual(pattern(100).slice(10, 20));
}));

it("finds paths as Linux does", () => onDisk((files) => {
  files.makeDir("/a/b", 1);
  files.write("/a/f", pattern(3), 1);
  expect(files.find("/a/./b/../f").path).toBe("/a/f");
  expect(files.find("/../../a").path).toBe("/a");
  expect(files.find("/a/new/deep").path).toBe("/a/new/deep");
  expect(files.find("/a".repeat(32)).path).toBe("/a".repeat(32));
  expect(errno(() => files.find("/a".repeat(33)))).toBe(errno(() => files.find(`/${"n".repeat(300)}`)));
  expect(errno(() => files.find("/a/f/x"))).toBe(20);
  expect(errno(() => files.find("/a/f/"))).toBe(20);
  expect(errno(() => files.find("/a/new/../f"))).toBe(2);
  expect(errno(() => files.find(""))).toBe(2);
  expect(errno(() => files.find("/a\0b"))).toBe(22);
  expect(errno(() => files.find(`/${"n".repeat(256)}`))).toBe(36);
  expect(errno(() => files.find("/abc".repeat(1100)))).toBe(36);
}));

it("refuses before it changes anything", () => onDisk((files) => {
  files.makeDir("/d", 1);
  files.write("/d/f", pattern(3), 1);
  expect(errno(() => files.write("/none/f", pattern(1), 2))).toBe(2);
  expect(errno(() => files.write("/d/f/g", pattern(1), 2))).toBe(20);
  expect(errno(() => files.write("/d", pattern(1), 2))).toBe(21);
  expect(errno(() => files.write("/d/f", new Uint8Array(MAX_FILE_BYTES + 1), 2))).toBe(27);
  expect(errno(() => files.remove("/d"))).toBe(39);
  expect(errno(() => files.remove("/"))).not.toBe(0);
  expect(errno(() => files.makeDir("/d/f", 2))).toBe(17);
  expect(errno(() => files.rename("/d", "/d/x"))).toBe(22);
  expect(errno(() => files.rename("/d/f", "/d"))).toBe(21);
  expect(files.read(files.file("/d/f"))).toEqual(pattern(3));
  expect(files.stat("/d/f").changed).toBe(1);
}));

it("moves files and folders, with everything below and nothing beside", () => onDisk((files, { storage: { sql } }) => {
  for (const d of ["/d é😀/in", "/d é😀!", "/d é😀0"]) files.makeDir(d, 1);
  files.write("/d é😀/in/%_'.txt", pattern(5), 1);
  files.write("/d é😀!/beside", pattern(2), 1);
  files.write("/d é😀0/beside", pattern(2), 1);
  const { id } = files.stat("/d é😀/in/%_'.txt");
  files.rename("/d é😀", "/moved");
  expect(files.stat("/moved/in/%_'.txt").id).toBe(id);
  expect(files.read(files.file("/moved/in/%_'.txt"))).toEqual(pattern(5));
  expect(files.list("/moved").map((e) => e.path)).toEqual(["/moved/in"]);
  expect(files.find("/d é😀").entry).toBeUndefined();
  expect(files.stat("/d é😀!/beside").size).toBe(2);
  expect(files.stat("/d é😀0/beside").size).toBe(2);
  files.write("/moved/tmp", pattern(9), 1);
  files.rename("/moved/tmp", "/moved/in/%_'.txt");
  expect(files.stat("/moved/in/%_'.txt").size).toBe(9);
  files.remove("/moved/in/%_'.txt");
  expect(sql.exec("SELECT COUNT(*) AS n FROM parts WHERE file NOT IN (SELECT id FROM files)").one().n).toBe(0);
}));

it("a file that is written again keeps its rows, and its time never stands still", () => onDisk((files, { storage: { sql } }) => {
  const rows = () => sql.exec("SELECT rowid, file, part, length(data) AS n FROM parts WHERE file = (SELECT id FROM files WHERE path = '/f') ORDER BY part").toArray();
  files.write("/f", pattern(2 * MB + 5), 7);
  const { id } = files.stat("/f"), before = rows();
  files.write("/f", pattern(2 * MB + 9), 7);
  expect([files.stat("/f").id, files.stat("/f").changed, rows().map((r) => r.rowid)]).toEqual([id, 8, before.map((r) => r.rowid)]);
  files.write("/f", pattern(3), 3);
  expect([files.stat("/f").changed, rows().map((r) => r.n), files.read(files.file("/f"))]).toEqual([9, [3], pattern(3)]);
  files.write("/f", pattern(0), 3);
  expect([rows(), files.read(files.file("/f")).length]).toEqual([[], 0]);
}));

it("Napkin's temporary files wait in memory, are files for whoever looks, and stay when nobody renames them", () => onDisk((files, { storage: { sql } }) => {
  const paths = () => sql.exec<{ path: string }>("SELECT path FROM files WHERE path GLOB '/d*' ORDER BY path").toArray().map((r) => r.path), temp = "/d/.f.blood-tmp-0-0";
  files.makeDir("/d", 1);
  files.write("/d/f", pattern(3), 1);
  const { id } = files.stat("/d/f"), bytes = pattern(9);
  files.begin();
  files.write(temp, bytes, 2);
  bytes.fill(0); // memory of the wasm
  expect([files.stat(temp).size, files.read(files.file(temp), 1, 3), files.list("/d").map((e) => e.path), paths()]).toEqual([9, pattern(9).slice(1, 4), [temp, "/d/f"], ["/d", "/d/f"]]);
  expect([errno(() => files.remove("/d")), errno(() => files.rename(temp, "/none/f")), errno(() => files.rename(temp, "/d")), errno(() => files.write("/none/.f.tmp", bytes, 1))]).toEqual([39, 2, 21, 2]);
  files.rename(temp, "/d/f");
  expect([files.stat("/d/f").id, files.read(files.file("/d/f")), files.find(temp).entry]).toEqual([id, pattern(9), undefined]);
  files.write(temp, pattern(1), 3);
  files.remove(temp);
  files.write("/d/.g.0.0.tmp", pattern(4), 3);
  files.rename("/d", "/d2");
  files.write("/d2/.h.tmp", pattern(5), 4);
  files.settle();
  expect([paths(), files.read(files.file("/d2/.h.tmp")), files.read(files.file("/d2/.g.0.0.tmp"))]).toEqual([["/d2", "/d2/.g.0.0.tmp", "/d2/.h.tmp", "/d2/f"], pattern(5), pattern(4)]);
  files.begin();
  files.write("/d2/.i.tmp", pattern(5), 4);
  files.forget();
  expect(files.find("/d2/.i.tmp").entry).toBeUndefined();
}));

it("after many random operations a disk with temporary files is as one without", async () => {
  const names = ["/a", "/b", "/a/x", "/a/y", "/b/x", "/b/in", "/b/in/z"], steps: ((files: Files, temp: string) => void)[] = [];
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n, one = () => names[random(names.length)]!;
  for (let i = 0; i < 600; i++) {
    const [p, q, size, how] = [one(), one(), random(5000), random(8)];
    steps.push(how < 4 ? (f, temp) => { const at = `${p.slice(0, p.lastIndexOf("/"))}/.t${temp}`; f.write(at, pattern(size), i); if (how > 0) f.rename(at, p); }
      : how === 4 ? (f) => f.write(p, pattern(size), i) : how === 5 ? (f) => f.makeDir(p, i) : how === 6 ? (f) => f.rename(p, q) : (f) => f.remove(p));
  }
  const run = async (temp: string) => {
    let out: unknown;
    await onDisk((files, { storage: { sql } }) => {
      const said = steps.map((step, i) => {
        if (i % 3 === 0) files.begin();
        const no = errno(() => step(files, temp));
        if (i % 3 === 2) files.settle();
        return no;
      });
      const all = sql.exec<{ path: string; kind: number }>("SELECT path, kind FROM files WHERE path NOT GLOB '/kept*' AND path NOT GLOB '/boards*' ORDER BY path").toArray();
      expect(sql.exec("SELECT COUNT(*) AS n FROM parts WHERE file NOT IN (SELECT id FROM files)").one().n).toBe(0);
      out = [said, all.map(({ path, kind }) => [path.replace(temp, ""), kind, kind === DIR ? 0 : Buffer.from(files.read(files.file(path))).toString("base64")])];
    });
    return out as [number[], unknown[]];
  };
  const plain = await run(".part"), waiting = await run(".tmp");
  expect(waiting).toEqual(plain);
  expect([plain[0].filter((n) => n === 0).length > 200, plain[1].length > 3]).toEqual([true, true]);
});

it("has the fonts, which nobody writes", () => onDisk((files) => {
  expect(files.list("/").map((e) => e.path)).toContain("/fonts");
  expect(files.list("/fonts").map((e) => [e.path, e.size])).toEqual([["/fonts/A.ttf", 3]]);
  expect(files.stat("/fonts").kind).toBe(DIR);
  expect(files.read(files.file("/fonts/A.ttf"), 1, 9)).toEqual(new Uint8Array([2, 3]));
  expect(errno(() => files.write("/fonts/A.ttf", pattern(1), 1))).toBe(30);
  expect(errno(() => files.write("/fonts/B.ttf", pattern(1), 1))).toBe(30);
  expect(errno(() => files.remove("/fonts/A.ttf"))).toBe(30);
}));
