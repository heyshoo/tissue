const TRIES = 4;

/**
 * Repeats what failed because an object restarted: `napkin mcp` sends each request once and takes a failure for the end.
 * `work` has to take a new stub each time, and must be safe to do twice. An overloaded object is left alone.
 */
export async function again<T>(work: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await work();
    } catch (e) {
      if (n === TRIES || (e as { overloaded?: boolean }).overloaded) throw e;
      await scheduler.wait(50 * 2 ** n * (0.5 + Math.random() / 2));
    }
  }
}

/** Fails when `work` takes longer than `ms`. It is not stopped by that, and may still get done. */
export function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(`no answer within ${ms / 1000} s`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The answer with all of its body here: until then the object may still restart, and only inside `again` that is no harm. */
export async function whole(response: Response): Promise<Response> {
  return new Response(response.body && (await response.arrayBuffer()), response);
}
