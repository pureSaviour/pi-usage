import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { answerQueries, QUERY_CHANNEL, SessionGate, type QueryResponse } from "../src/query.ts";
import { queryUsage } from "../src/service.ts";
import type { Config } from "../src/config.ts";
import type { Result } from "../src/types.ts";
import { fakeContext, stubFetch } from "./helpers.ts";

const config: Config = { timeoutMs: 5000, accounts: [], disabledProviders: [] };
let cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.reverse()) fn(); cleanup = []; });

function ask(bus: ReturnType<typeof createEventBus>, request: Record<string, unknown>): Promise<QueryResponse> | undefined {
  let answer: Promise<QueryResponse> | undefined;
  bus.emit(QUERY_CHANNEL, { version: 1, ...request, respond: (p: Promise<QueryResponse>) => { answer = p; } });
  return answer;
}

describe("query protocol v1", () => {
  test("answers synchronously with the same results as /usage all, narrowed to the asked providers", async () => {
    const { restore } = stubFetch({ "/user/balance": { json: { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "12.5" }] } } });
    cleanup.push(restore);
    const bus = createEventBus();
    const ctx = fakeContext({ deepseek: { apiKey: "sk-test" }, moonshot: { apiKey: "sk-other" } });
    const seen: (ReadonlySet<string> | undefined)[] = [];
    answerQueries(bus, {
      run: (providers, signal) => { seen.push(providers); return queryUsage(config, ctx, signal, { target: "all", providers }); },
    });
    const answer = ask(bus, { providers: ["deepseek", "bad\u001bid"] });
    assert.ok(answer, "respond must be called inside the emit");
    const response = await answer;
    assert.equal(response.version, 1);
    assert.deepEqual([...seen[0]!], ["deepseek"]);
    assert.deepEqual(response.results.map(r => r.provider), ["deepseek"]);
    assert.equal(response.results[0].status, "ok");
    assert.equal(response.results[0].snapshot!.metrics[0].remaining, 12.5);
    assert.ok(Object.isFrozen(response.results));
  });

  test("attaches per-model session usage when asked", async () => {
    const bus = createEventBus();
    const result: Result = { name: "DeepSeek", provider: "deepseek", status: "ok", snapshot: { metrics: [] }, checkedAt: new Date().toISOString() };
    answerQueries(bus, {
      run: async () => [result],
      session: () => new Map([["deepseek", { cost: 0.5, totalTokens: 1000, calls: 2, providerReported: false,
        models: [{ model: "deepseek-chat", cost: 0.5, totalTokens: 1000, calls: 2, providerReported: false, inputTokens: 800, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 }] }]]),
    });
    const response = await ask(bus, { includeSession: true })!;
    assert.equal(response.results[0].sessionUsage?.models[0].model, "deepseek-chat");
    const plain = await ask(bus, {})!;
    assert.equal(plain.results[0].sessionUsage, undefined);
  });

  test("rejects outside a session and ignores malformed requests", async () => {
    const bus = createEventBus();
    answerQueries(bus, { run: () => undefined });
    await assert.rejects(ask(bus, {})!, /no active session/);
    let called = false;
    bus.emit(QUERY_CHANNEL, { version: 2, respond: () => { called = true; } });
    bus.emit(QUERY_CHANNEL, null);
    assert.equal(called, false);
  });

  test("without pi-usage nobody answers", () => {
    assert.equal(ask(createEventBus(), {}), undefined);
  });
});

describe("session gate", () => {
  test("a query that arrives before the session starts waits for it", async () => {
    const gate = new SessionGate<string>();
    const waiting = gate.wait(AbortSignal.timeout(1000), 1000);
    gate.open("ctx");
    assert.equal(await waiting, "ctx");
    assert.equal(await gate.wait(AbortSignal.timeout(1000), 1000), "ctx", "an open gate answers at once");
  });

  test("gives up on timeout, abort or shutdown", async () => {
    const gate = new SessionGate<string>();
    assert.equal(await gate.wait(AbortSignal.timeout(1000), 10), undefined);
    const controller = new AbortController();
    const aborted = gate.wait(controller.signal, 1000);
    controller.abort();
    assert.equal(await aborted, undefined);
    const closing = gate.wait(AbortSignal.timeout(1000), 1000);
    gate.close();
    assert.equal(await closing, undefined);
  });
});
