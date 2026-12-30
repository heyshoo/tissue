// What the tests of saved pictures and of uploaded images share.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { deflateSync, inflateSync } from "node:zlib";
import { vi } from "vitest";
import { call, send, stub } from "./helpers";

export const sha = async (bytes: BufferSource) => Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
export const inside = <T>(board: string, work: (o: any) => T | Promise<T>) => runInDurableObject(stub(board), (o) => work(o));
export const page = (body: string, head = "") => `<!doctype html><style>*{margin:0}</style>${head}${body}`;

export async function put(board: string, path: string, body: BodyInit, project = "default") {
  const r = await send(`/files/${project}/${path}?board=${board}`, { method: "PUT", body });
  if (r.status !== 200) throw new Error(`${path}: ${r.status} ${await r.text()}`);
}
export const cardsOf = async (board: string, project = "") => (await call("board.get", {}, { board, project })).cards as { id: string; code: string; htmlPath?: string }[];
export const idOf = async (board: string, name: string) => (await cardsOf(board)).find((c) => c.htmlPath?.endsWith(`/${name}`))!.id;

/** A PNG of one colour, or of noise: with 256 levels it does not get smaller at all. */
export function png(w: number, h: number, colour: [number, number, number] | null, levels = 256): Uint8Array<ArrayBuffer> {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0, seed = 1; y < h; y++) for (let x = 0; x < w * 3; x++) raw[y * (w * 3 + 1) + 1 + x] = colour ? colour[x % 3]! : ((seed = (seed * 48271) % 2147483647) >> 8) % levels;
  const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    let crc = 0xffffffff;
    for (const b of body) crc = table[(crc ^ b) & 255]! ^ (crc >>> 8);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return new Uint8Array(Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

/** Both buckets have the same methods, and only their keys tell them apart: an image's has two parts, a picture's three. */
const isOf = (name: "PICTURES" | "IMAGES", key: unknown) => String(Array.isArray(key) ? key[0] : key).split("/").length === (name === "IMAGES" ? 2 : 3);
/** Each call of the bucket's `method` goes through `work`, which gets what does the real one. */
export function through(name: "PICTURES" | "IMAGES", method: "get" | "put" | "delete", work: (real: () => Promise<any>, ...args: any[]) => Promise<any>) {
  const bucket = Object.getPrototypeOf(env.PICTURES) as R2Bucket, real = bucket[method] as (...args: any[]) => Promise<any>, calls = vi.fn(work);
  const spy = vi.spyOn(bucket, method).mockImplementation(function (this: R2Bucket, ...args: any[]) { return isOf(name, args[0]) ? calls(() => real.apply(this, args), ...args) : real.apply(this, args); } as any);
  return Object.assign(calls, { mockRestore: () => spy.mockRestore() });
}

/** The pixels of a PNG, without what is transparent. */
export function pixels(bytes: Uint8Array) {
  const all = Buffer.from(bytes), data: Buffer[] = [], width = all.readUInt32BE(16), height = all.readUInt32BE(20), of = all[25] === 6 ? 4 : 3;
  for (let at = 8; at < all.length; at += 12 + all.readUInt32BE(at)) if (all.toString("latin1", at + 4, at + 8) === "IDAT") data.push(all.subarray(at + 8, at + 8 + all.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(data)), line = width * of, out = new Uint8Array(line * height);
  for (let y = 0; y < height; y++) {
    const how = raw[y * (line + 1)]!;
    for (let i = 0; i < line; i++) {
      const a = i < of ? 0 : out[y * line + i - of]!, b = y ? out[(y - 1) * line + i]! : 0, c = i < of || !y ? 0 : out[(y - 1) * line + i - of]!;
      const p = a + b - c, near = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * line + i] = raw[y * (line + 1) + 1 + i]! + [0, a, b, (a + b) >> 1, near][how]!;
    }
  }
  return { width, height, rgb: out, at: (x: number, y: number) => out.subarray((y * width + x) * of, (y * width + x) * of + 3) };
}
