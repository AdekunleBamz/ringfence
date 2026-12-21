/**
 * A stand-in for an operator's HTTP API in tests: each call gets the next
 * scripted reply, and every request is kept for the test to look at.
 */
export type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang';

/** An operator that gives each call the next scripted reply and keeps what it was asked. */
export function scripted(...replies: Reply[]) {
  const asked: Array<{ path: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetchStub: typeof fetch = async (input, init) => {
    asked.push({
      path: String(input).split('/').at(-1) ?? '',
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const next = replies.shift();
    if (!next) throw new Error('No reply scripted for this call');
    if (next === 'hang') {
      // Never answers; only the oracle's own timeout ends the wait. AbortSignal.timeout doesn't
      // keep Node running on its own, so hold the event loop open until it fires.
      const hold = setInterval(() => {}, 1_000);
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => {
          clearInterval(hold);
          reject(init.signal?.reason);
        }),
      );
    }
    const body = next.body === undefined ? null : typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
    return new Response(body, {
      status: next.status,
      headers: { 'content-type': 'application/json', ...next.headers },
    });
  };
  return { fetch: fetchStub, asked };
}

export const camara = (status: number, code: string, message = code) => ({ status, body: { status, code, message } });
