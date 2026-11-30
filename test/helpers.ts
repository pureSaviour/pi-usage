import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface Captured { url: URL; method: string; headers: Headers; body: string }
type Reply = { status?: number; json: unknown };

/** Replaces global fetch for one test. Replies are matched by `Action` or path, in order. */
export function stubFetch(routes: Record<string, Reply | Reply[]>): { calls: Captured[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: Captured[] = [];
  const queues = new Map(Object.entries(routes).map(([key, value]) => [key, Array.isArray(value) ? [...value] : [value]]));
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" });
    const key = url.searchParams.get("Action") ?? url.pathname;
    const queue = queues.get(key);
    const reply = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (!reply) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

export function withEnv(values: Record<string, string | undefined>): () => void {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  };
}

/** Minimal ExtensionContext: providers with stored auth and resolved AuthResult values. */
export function fakeContext(providers: Record<string, { apiKey?: string; env?: Record<string, string> }>, current?: string): ExtensionContext {
  const registry = {
    getAll: () => [],
    getRegisteredProviderIds: () => Object.keys(providers),
    getProviderAuthStatus: (id: string) => providers[id]?.apiKey ? { configured: true, source: "stored" } : { configured: false },
    getProviderAuth: async (id: string) => providers[id]?.apiKey ? { auth: { apiKey: providers[id].apiKey }, env: providers[id].env, source: "stored API key" } : undefined,
    isUsingOAuth: () => false,
  };
  return { modelRegistry: registry, model: current ? { provider: current, id: "m" } : undefined } as unknown as ExtensionContext;
}
