import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { DISCOVER_CHANNEL, discoverHints, type DiscoverRequest } from "../src/integration.ts";
import { accountsFor, queryUsage } from "../src/service.ts";
import type { Config } from "../src/config.ts";
import { fakeContext, stubFetch } from "./helpers.ts";

const config = (accounts: Config["accounts"] = []): Config => ({ timeoutMs: 5000, accounts, disabledProviders: [] });
let cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.reverse()) fn(); cleanup = []; });

describe("discover protocol v1", () => {
  test("collects hints synchronously from Pi's event bus", () => {
    const bus = createEventBus();
    let seen: DiscoverRequest | undefined;
    bus.on(DISCOVER_CHANNEL, (data: unknown) => {
      const request = data as DiscoverRequest;
      seen = request;
      request.register({ provider: "my-ark", adapter: "volcengine-ark", name: "我的方舟", source: "test-ext" });
    });
    const hints = discoverHints(bus);
    assert.equal(seen?.version, 1);
    assert.ok(seen?.adapters.includes("volcengine-coding"));
    assert.deepEqual(hints.get("my-ark"), { provider: "my-ark", adapter: "volcengine-ark", name: "我的方舟", source: "test-ext" });
  });
  test("ignores unknown adapters, built-in redirects, late and duplicate registrations", async () => {
    const bus = createEventBus();
    let late: DiscoverRequest | undefined;
    bus.on(DISCOVER_CHANNEL, (data: unknown) => {
      const request = data as DiscoverRequest;
      request.register({ provider: "x", adapter: "no-such-adapter" });
      request.register({ provider: "openai", adapter: "deepseek" }); // would send an OpenAI key to DeepSeek
      request.register({ provider: "dup", adapter: "volcengine-ark", name: "first" });
      request.register({ provider: "dup", adapter: "volcengine-coding", name: "second" });
      request.register({ provider: "evil\u001b[2J", adapter: "volcengine-ark" });
      late = request;
    });
    bus.on(DISCOVER_CHANNEL, () => { throw new Error("listener bug"); });
    const hints = discoverHints(bus);
    late!.register({ provider: "late", adapter: "volcengine-ark" });
    assert.deepEqual([...hints.keys()], ["dup"]);
    assert.equal(hints.get("dup")!.name, "first");
  });
  test("works with no listeners and no bus", () => {
    assert.equal(discoverHints(createEventBus()).size, 0);
    assert.equal(discoverHints(undefined).size, 0);
  });
});

describe("accounts from hints", () => {
  const hints = new Map([["acme-ark", { provider: "acme-ark", adapter: "volcengine-coding", name: "Acme 方舟", source: "pi-more-modelist" }]]);
  test("automatic accounts take the hinted adapter and name", () => {
    const accounts = accountsFor(config(), fakeContext({ "acme-ark": { apiKey: "k" }, "volcengine-ark": { apiKey: "k" } }), hints);
    assert.deepEqual(accounts, [
      { id: "acme-ark", provider: "acme-ark", name: "Acme 方舟", adapter: "volcengine-coding", discoveredBy: "pi-more-modelist" },
      { id: "volcengine-ark", provider: "volcengine-ark", name: "火山方舟" },
    ]);
  });
  test("explicit configuration still wins", () => {
    const accounts = accountsFor(config([
      { id: "a", provider: "acme-ark", adapter: "volcengine-agent" },
      { id: "b", provider: "acme-ark" },
    ]), fakeContext({ "acme-ark": { apiKey: "k" } }), hints);
    assert.deepEqual(accounts.map(a => [a.id, a.adapter]), [["a", "volcengine-agent"], ["b", "volcengine-coding"]]);
  });
  test("a hinted provider is queried with the AccessKey stored in its Pi credential", async () => {
    const { calls, restore } = stubFetch({ GetCodingPlanUsage: { json: { Result: { QuotaUsage: [{ Level: "session", Percent: 40 }] } } } });
    cleanup.push(restore);
    const ctx = fakeContext({ "acme-ark": { apiKey: "ark-key", env: { VOLCENGINE_ACCESS_KEY: "AKLTstored", VOLCENGINE_SECRET_KEY: "SKstored" } } }, "acme-ark");
    const [result] = await queryUsage(config(), ctx, AbortSignal.timeout(5000), { hints });
    assert.equal(result.status, "ok", result.message);
    assert.equal(result.name, "Acme 方舟");
    assert.equal(result.snapshot!.metrics[0].usedPercent, 40);
    assert.match(calls[0].headers.get("authorization")!, /Credential=AKLTstored\//);
  });
});
