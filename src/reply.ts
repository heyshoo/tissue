export const json = { "content-type": "application/json" };

/** Thrown in the middle of an operation that is too large for the board: nothing of it stays, and the caller is told why. */
export class TooMuch extends Error {}

/** The body of every refusal; a 401 also says that a token is needed. */
export function failure(status: number, error: string): Response {
  return new Response(JSON.stringify(status === 401 ? { authRequired: true, error } : { error }), { status, headers: json });
}
export const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
export const answer = (body: object, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { headers: { ...json, ...headers } });
