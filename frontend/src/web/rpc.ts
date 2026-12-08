/**
 * A small typed request/response layer between the page and the data worker.
 * The worker `expose`s an object of async functions; the page `wrap`s the
 * worker and calls them as if they were local. The worker can also push
 * events (data changed, progress) to the page.
 */
type Fn = (...args: never[]) => unknown;
export type Remote<T> = { [K in keyof T]: T[K] extends Fn ? (...a: Parameters<T[K]>) => Promise<Awaited<ReturnType<T[K]>>> : never };

interface Req { id: number; method: string; args: unknown[] }
type Res = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: { name: string; message: string; code?: string } };
interface Evt { event: string; data: unknown }

/** Worker side. Returns `emit` for pushing events to the page. */
export function expose(api: Record<string, Fn>, scope: { postMessage(m: unknown): void; addEventListener(t: "message", l: (e: MessageEvent) => void): void }) {
  scope.addEventListener("message", async (e: MessageEvent) => {
    const m = e.data as Req;
    if (typeof m?.id !== "number") return;
    try {
      const fn = api[m.method];
      if (typeof fn !== "function") throw new Error(`Unknown method ${m.method}`);
      const value = await (fn as (...a: unknown[]) => unknown)(...m.args);
      scope.postMessage({ id: m.id, ok: true, value } satisfies Res);
    } catch (err) {
      const x = err as Error & { code?: string };
      scope.postMessage({ id: m.id, ok: false, error: { name: x?.name ?? "Error", message: x?.message ?? String(err), code: x?.code } } satisfies Res);
    }
  });
  return (event: string, data?: unknown) => scope.postMessage({ event, data } satisfies Evt);
}

export class RemoteError extends Error {
  constructor(message: string, readonly remoteName: string, readonly code?: string) {
    super(message);
    this.name = remoteName;
  }
}

/** Page side. */
export function wrap<T extends object>(worker: Worker): { api: Remote<T>; on(event: string, cb: (data: unknown) => void): () => void } {
  let next = 1;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  const listeners = new Map<string, Set<(d: unknown) => void>>();
  worker.addEventListener("message", (e: MessageEvent) => {
    const m = e.data as Res | Evt;
    if ("event" in m) {
      listeners.get(m.event)?.forEach((cb) => cb(m.data));
      return;
    }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.value);
    else p.reject(new RemoteError(m.error.message, m.error.name, m.error.code));
  });
  const api = new Proxy({} as Remote<T>, {
    get: (_t, method) =>
      typeof method !== "string" || method === "then"
        ? undefined
        : (...args: unknown[]) =>
            new Promise((resolve, reject) => {
              const id = next++;
              pending.set(id, { resolve, reject });
              worker.postMessage({ id, method, args } satisfies Req);
            }),
  });
  return {
    api,
    on(event, cb) {
      let s = listeners.get(event);
      if (!s) listeners.set(event, (s = new Set()));
      s.add(cb);
      return () => s!.delete(cb);
    },
  };
}
