export const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** So much more of a request that is too large is read and thrown away: a client that is cut off while it sends never sees why. */
const MAX_THROWN_AWAY = 16 * 1024 * 1024;

/**
 * The whole body, or null when it is larger than `most` bytes, or `spend` says that a part is too much for a limit that several
 * bodies share.
 */
export async function readBody(from: Request | Response, most: number, spend: (bytes: number) => boolean = () => true): Promise<Uint8Array | null> {
  const end = from instanceof Request ? most + MAX_THROWN_AWAY : most;
  if (Number(from.headers.get("content-length") ?? 0) > end) {
    await from.body?.cancel();
    return null;
  }
  if (!from.body) return new Uint8Array(0);
  let parts: Uint8Array[] = [], size = 0;
  for await (const part of from.body as ReadableStream<Uint8Array>) {
    size += part.length;
    if (size > end || !spend(part.length)) return null; // leaving the loop cancels the rest
    if (size > most) parts = [];
    else parts.push(part);
  }
  if (size > most) return null;
  if (parts.length === 1) return parts[0]!;
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}
