import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createEventBus, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ROUTED_CHANNEL, RouteTracker, latestResponse, routeLine, type Route } from "../src/route.ts";
import { accountsFor, queryUsage } from "../src/service.ts";
import { ROUTED_MARK, UsageStatus } from "../src/status.ts";
import type { Config } from "../src/config.ts";
import { stubFetch, withEnv } from "./helpers.ts";

const ROUTER = { provider: "router", id: "auto", api: "pi-virtual" };
const GLM = { provider: "volcengine-coding", id: "glm-5.4", api: "openai-completions" };
const DS = { provider: "siliconflow", id: "deepseek-ai/DeepSeek-V4-Pro", api: "openai-completions" };
const MODELS = [ROUTER, GLM, DS];
const config: Config = { timeoutMs: 5000, accounts: [], disabledProviders: [] };
const reply = (model: { provider: string; id: string }, stopReason = "stop") =>
  ({ type: "message", message: { role: "assistant", api: "openai-completions", provider: model.provider, model: model.id, stopReason } });

let cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.reverse()) fn(); cleanup = []; });

/** Every provider in MODELS is logged in, the router included, as Pi may report it. */
function context(model: object | undefined, branch: unknown[] = [], statuses?: string[]): ExtensionContext {
  return {
    model,
    hasUI: statuses !== undefined,
    ui: { setStatus: (_key: string, text: string | undefined) => { if (text) statuses?.push(text); } },
    sessionManager: { getBranch: () => branch },
    modelRegistry: {
      getAll: () => MODELS,
      getRegisteredProviderIds: () => [...new Set(MODELS.map(m => m.provider))],
      getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
      getProviderAuth: async (id: string) => ({ auth: { apiKey: `${id}-key` }, source: "stored API key" }),
      isUsingOAuth: () => false,
    },
  } as unknown as ExtensionContext;
}

describe("route tracking", () => {
  test("follows the latest routing decision announced on the event bus", () => {
    const bus = createEventBus();
    let changes = 0;
    const tracker = new RouteTracker(bus, () => changes++);
    const ctx = context(ROUTER, [reply(GLM)]);
    assert.deepEqual(tracker.resolve(ctx), { model: GLM, source: "response" });
    bus.emit(ROUTED_CHANNEL, { version: 1, at: 1, reason: "user", model: "siliconflow/deepseek-ai/DeepSeek-V4-Pro", why: "", strategy: [] });
    bus.emit(ROUTED_CHANNEL, { version: 1, model: "siliconflow/deepseek-ai/DeepSeek-V4-Pro" });
    assert.deepEqual(tracker.resolve(ctx), { model: DS, source: "announced" });
    assert.equal(changes, 1, "a repeated decision is not a change");
  });
  test("ignores malformed announcements and models the registry does not have", () => {
    const bus = createEventBus();
    let changes = 0;
    const tracker = new RouteTracker(bus, () => changes++);
    for (const data of [null, { version: 2, model: "siliconflow/x" }, { version: 1, model: "no-slash" }, { version: 1, model: 42 },
      { version: 1, model: "silicon\u0007flow/x" }, { version: 1, model: "/x" }])
      bus.emit(ROUTED_CHANNEL, data);
    assert.equal(changes, 0);
    bus.emit(ROUTED_CHANNEL, { version: 1, model: "gone/model" });
    assert.deepEqual(tracker.resolve(context(ROUTER, [reply(GLM)])), { model: GLM, source: "response" }, "unknown key falls back");
  });
  test("only applies to a virtual selected model, and reset forgets announcements", () => {
    const bus = createEventBus();
    const tracker = new RouteTracker(bus);
    bus.emit(ROUTED_CHANNEL, { version: 1, model: "siliconflow/deepseek-ai/DeepSeek-V4-Pro" });
    assert.equal(tracker.resolve(context(GLM)), undefined);
    tracker.reset();
    assert.equal(tracker.resolve(context(ROUTER)), undefined, "nothing routed yet");
  });
  test("the branch fallback skips failed, aborted and virtual responses", () => {
    const branch = [reply(GLM), reply(DS, "error"), reply(DS, "aborted"), { type: "message", message: { role: "assistant", api: "pi-virtual", provider: "router", model: "auto" } }, { type: "message", message: { role: "user" } }];
    assert.equal(latestResponse(branch, MODELS as never), GLM);
    assert.equal(routeLine({ model: GLM, source: "response" } as Route), "当前路由：volcengine-coding/glm-5.4 · 来自最近一次响应");
  });
});

describe("accounts under a router", () => {
  const siliconflow = () => {
    const s = stubFetch({ "/v1/user/info": { json: { code: 20000, data: { totalBalance: "11.5" } } } });
    cleanup.push(s.restore);
    return s;
  };
  test("the router's own provider is never an account", () => {
    assert.ok(!accountsFor(config, context(ROUTER)).some(a => a.provider === "router"));
  });
  test("the current account is the routed model's, explicit targets ignore the route", async () => {
    siliconflow();
    const route: Route = { model: DS as never, source: "announced" };
    const [current] = await queryUsage(config, context(ROUTER), AbortSignal.timeout(5000), { route });
    assert.equal(current.provider, "siliconflow");
    assert.equal(current.snapshot?.metrics[0].remaining, 11.5);
    const explicit = await queryUsage(config, context(ROUTER), AbortSignal.timeout(5000), { target: "volcengine-coding", route });
    assert.deepEqual(explicit.map(r => r.provider), ["volcengine-coding"]);
  });
  test("a virtual model with no route has no current account", async () => {
    assert.deepEqual(await queryUsage(config, context(ROUTER), AbortSignal.timeout(5000)), []);
  });
});

describe("footer under a router", () => {
  test("marks the routed account, and waits when nothing is routed yet", async () => {
    cleanup.push(withEnv({ PI_USAGE_CONFIG: "Z:/pi-usage-test/missing.json" }));
    const s = stubFetch({ "/v1/user/info": { json: { code: 20000, data: { totalBalance: "11.5" } } } });
    cleanup.push(s.restore);
    let route: Route | undefined;
    const statuses: string[] = [];
    const status = new UsageStatus(() => new Map(), () => route);
    const ctx = context(ROUTER, [], statuses);
    status.enabled = true;
    await status.refresh(ctx, true);
    assert.equal(statuses.at(-1), `${ROUTED_MARK}等待路由到具体模型`);
    route = { model: DS as never, source: "announced" };
    await status.refresh(ctx);
    assert.equal(statuses.at(-1), `${ROUTED_MARK}硅基流动 SiliconFlow · 余额 11.5 CNY`, "a new routed provider refreshes at once");
    const calls = s.calls.length;
    await status.refresh(ctx);
    assert.equal(s.calls.length, calls, "the same routed provider waits for the interval");
  });
});
