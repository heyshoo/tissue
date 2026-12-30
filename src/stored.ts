import { again, whole, within } from "./again";
import type { Drawn, Failed } from "./board";
import { log } from "./engine";

/** Longer than R2 takes; then the board draws the picture, which takes less than that for most. */
export const TOO_SLOW = { ms: 3000 };

/**
 * A picture for whoever may have it: `ask` goes to the board, which checks that, and answers with the picture itself or with its key in
 * the bucket, so that the bytes do not go through the board. What the bucket cannot give is drawn.
 */
export async function picture(env: Env, ask: (failed?: Failed) => Promise<Drawn | null>): Promise<Response | null> {
  const answered = (failed?: Failed) => again(async () => {
    const drawn = await ask(failed);
    return drawn instanceof Response ? whole(drawn) : drawn;
  });
  const drawn = await answered();
  if (drawn === null || drawn instanceof Response) return drawn;
  const { object: key, headers } = drawn, bytes = await fetched(env, key);
  if (bytes) return new Response(bytes, { headers });
  const second = await answered({ object: key, lost: bytes === null });
  if (second !== null && !(second instanceof Response)) throw new Error("the board did not draw the picture");
  return second;
}

/** Null when there is none, undefined when the bucket fails or is slow. All of it, as what stops halfway can then still be drawn. */
export async function fetched(env: Env, key: string): Promise<ArrayBuffer | null | undefined> {
  try {
    return await within(TOO_SLOW.ms, env.PICTURES.get(key).then((object) => object && object.arrayBuffer()));
  } catch (e) {
    log("the bucket failed", { error: String(e) }, "error");
    return undefined;
  }
}
