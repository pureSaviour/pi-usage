import type { Result, SessionUsage } from "./types.ts";

/**
 * Query protocol, version 1 (docs/INTEGRATION.md).
 *
 * Another extension, for example pi-router, asks pi-usage for balances and
 * quotas over Pi's shared event bus instead of importing it:
 *
 *   pi.events.emit("pi-usage:v1:query", { version: 1, providers, signal, respond });
 *
 * pi-usage calls `respond` synchronously with a promise of the results. The
 * query takes the same path as `/usage all`: the same accounts, adapters,
 * timeouts and redacted error messages. Nothing is cached or pushed; when
 * pi-usage is not installed nobody answers and the caller sees no `respond`.
 */
export const QUERY_CHANNEL = "pi-usage:v1:query";

export interface QueryRequest {
  readonly version: 1;
  /** Provider ids to query. Omitted or empty: every account `/usage all` would query. */
  readonly providers?: readonly string[];
  /** Also return the current session's per-model usage for each provider. */
  readonly includeSession?: boolean;
  /** Cancels the query; pi-usage's own per-account timeout still applies. */
  readonly signal?: AbortSignal;
  /** Called synchronously by pi-usage, at most once. */
  respond(result: Promise<QueryResponse>): void;
}

export interface QueryResponse {
  readonly version: 1;
  readonly results: readonly Result[];
}

interface EventBusLike { on(channel: string, handler: (data: unknown) => void): unknown }

export interface QueryRunner {
  /** Undefined outside a session, e.g. after shutdown. */
  run(providers: ReadonlySet<string> | undefined, signal: AbortSignal): Promise<Result[]> | undefined;
  session?(): Map<string, SessionUsage>;
}

/**
 * The live session, for queries that arrive before pi-usage's own
 * `session_start` handler ran: extensions start in load order, so another
 * extension may ask first. Such a query waits for the session instead of
 * failing, which keeps the load order irrelevant.
 */
export class SessionGate<T> {
  private current?: T;
  private waiters = new Set<(value: T | undefined) => void>();

  open(value: T): void {
    this.current = value;
    for (const wake of [...this.waiters]) wake(value);
  }
  close(): void {
    this.current = undefined;
    for (const wake of [...this.waiters]) wake(undefined);
  }
  get value(): T | undefined { return this.current; }

  /** The session, waiting up to `timeoutMs` for one to start. Undefined on timeout, close or abort. */
  wait(signal: AbortSignal, timeoutMs: number): Promise<T | undefined> {
    if (this.current !== undefined) return Promise.resolve(this.current);
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const finish = (value: T | undefined) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.waiters.delete(finish);
        resolve(value);
      };
      const onAbort = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(finish);
    });
  }
}

const providerId = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 100 && !/[\x00-\x1f\x7f-\x9f]/.test(value) ? value : undefined;

/** Copies only public result fields; adapters already redact messages. */
function publicResult(result: Result, session: Map<string, SessionUsage> | undefined): Result {
  const { name, provider, status, snapshot, auth, message, checkedAt } = result;
  const sessionUsage = session?.get(provider) ?? result.sessionUsage;
  return structuredClone({ name, provider, status, snapshot, auth, message, checkedAt, ...(sessionUsage ? { sessionUsage } : {}) });
}

export function answerQueries(events: EventBusLike, runner: QueryRunner): void {
  events.on(QUERY_CHANNEL, data => {
    const request = (data ?? {}) as Partial<QueryRequest>;
    if (request.version !== 1 || typeof request.respond !== "function") return;
    const requested = Array.isArray(request.providers) ? request.providers.map(providerId).filter((p): p is string => !!p) : [];
    const providers = requested.length ? new Set(requested) : undefined;
    const signal = request.signal instanceof AbortSignal ? request.signal : new AbortController().signal;
    const pending = runner.run(providers, signal);
    const result: Promise<QueryResponse> = pending
      ? pending.then(results => {
        const session = request.includeSession ? runner.session?.() : undefined;
        return Object.freeze({ version: 1 as const, results: Object.freeze(results.map(r => publicResult(r, session))) });
      })
      : Promise.reject(new Error("pi-usage has no active session."));
    // Callers that never read the promise must not cause an unhandled rejection.
    result.catch(() => undefined);
    try { request.respond(result); } catch { /* The caller's bug, not ours. */ }
  });
}
