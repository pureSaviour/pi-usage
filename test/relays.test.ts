import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { queryModelScope, querySiliconFlow } from "../src/relays.ts";
import { UsageError } from "../src/types.ts";
import { stubFetch } from "./helpers.ts";

const auth = { token: "inference-key", oauth: false };
const signal = () => AbortSignal.timeout(5000);
let cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.reverse()) fn(); cleanup = []; });
const stub = (routes: Parameters<typeof stubFetch>[0]) => { const s = stubFetch(routes); cleanup.push(s.restore); return s; };
const rejectsWith = (promise: Promise<unknown>, status: string, message: RegExp) =>
  assert.rejects(promise, (error: unknown) => error instanceof UsageError && error.status === status && message.test(error.message));

describe("SiliconFlow balance", () => {
  test("reads the balance while /v1/user/info still answers", async () => {
    const { calls } = stub({ "/v1/user/info": { json: { code: 20000, status: true, data: { balance: "1.5", chargeBalance: "10", totalBalance: "11.5" } } } });
    const snapshot = await querySiliconFlow(auth, signal());
    assert.equal(calls[0].url.href, "https://api.siliconflow.cn/v1/user/info");
    assert.equal(calls[0].headers.get("authorization"), "Bearer inference-key");
    assert.deepEqual(snapshot.metrics.map(m => [m.label, m.remaining, m.unit]), [["账户总余额", 11.5, "CNY"], ["充值余额", 10, "CNY"], ["赠送余额", 1.5, "CNY"]]);
  });
  test("the retired endpoint is unsupported, with where to look instead", async () => {
    stub({ "/v1/user/info": { status: 410, json: { code: 20092, message: "This endpoint is deprecated and is no longer available.", data: null } } });
    await rejectsWith(querySiliconFlow(auth, signal()), "unsupported", /2026-08-14.*cloud\.siliconflow\.cn/);
  });
  test("an invalid key is reported as such, not as the retirement", async () => {
    stub({ "/v1/user/info": { status: 401, json: { code: 30014, message: "Token is invalid.", data: null } } });
    await rejectsWith(querySiliconFlow(auth, signal()), "missing-auth", /API Key/);
  });
});

describe("ModelScope 魔粒 balance", () => {
  test("reports the available balance, frozen amount, and calls per model tier", async () => {
    const { calls } = stub({ "/openapi/v1/magicubes/balance": { json: { success: true, data: { total_balance: 1000, available_balance: 998.5, frozen_amount: 1.5 }, request_id: "r" } } });
    const snapshot = await queryModelScope(auth, signal());
    assert.equal(calls[0].url.href, "https://modelscope.cn/openapi/v1/magicubes/balance");
    assert.equal(calls[0].headers.get("authorization"), "Bearer inference-key");
    assert.deepEqual(snapshot.metrics, [{ kind: "balance", label: "可用魔粒", remaining: 998.5, unit: "魔粒" }]);
    assert.match(snapshot.notes![0], /1\.5 魔粒/);
    assert.match(snapshot.notes![1], /轻量 1997 次 \/ 主流 998 次 \/ 旗舰 499 次/);
  });
  test("no frozen note when nothing is frozen", async () => {
    stub({ "/openapi/v1/magicubes/balance": { json: { success: true, data: { total_balance: 0, available_balance: 0, frozen_amount: 0 } } } });
    const snapshot = await queryModelScope(auth, signal());
    assert.equal(snapshot.metrics[0].remaining, 0);
    assert.equal(snapshot.notes!.length, 1);
  });
  test("a rejected token is missing-auth; a business failure keeps its code", async () => {
    stub({ "/openapi/v1/magicubes/balance": [
      { status: 401, json: { success: false, code: "InvalidAuthentication", message: "Invalid authentication" } },
      { json: { success: false, code: "Throttled", message: "slow down" } },
    ] });
    await rejectsWith(queryModelScope(auth, signal()), "missing-auth", /Access Token/);
    await rejectsWith(queryModelScope(auth, signal()), "error", /Throttled/);
  });
});
