import type { QueryAuth } from "./auth.ts";
import { requestJson, type ErrorCodeReader } from "./http.ts";
import { compact, numeric, object, text, UsageError, type Metric, type Snapshot } from "./types.ts";

/**
 * Platforms that host many vendors' open models behind one key.
 * Both balance queries take the inference key itself as a Bearer token.
 */

const headers = (auth: QueryAuth) => ({ Authorization: `Bearer ${auth.token}`, Accept: "application/json", "User-Agent": "pi-usage" });
const CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const readCode: ErrorCodeReader = body => {
  const code = object(body).code;
  const value = typeof code === "number" ? String(code) : text(code);
  return value && CODE.test(value) ? value : undefined;
};
const balance = (label: string, value: unknown, unit: string): Metric | undefined => {
  const remaining = numeric(value);
  return remaining === undefined ? undefined : { kind: "balance", label, remaining, unit };
};

// SiliconFlow (硅基流动), China site. The international site is a separate account.
const SILICONFLOW_INFO = "https://api.siliconflow.cn/v1/user/info";
/** Returned since the endpoint was retired: HTTP 410, `{"code":20092,...}`. */
const SILICONFLOW_RETIRED_CODE = "20092";
const SILICONFLOW_RETIRED = "硅基流动已于 2026-08-14 停用余额查询接口 /v1/user/info，官方尚未提供替代接口。余额与代金券请在 https://cloud.siliconflow.cn 的「余额充值」页查看。";

export async function querySiliconFlow(auth: QueryAuth, signal: AbortSignal): Promise<Snapshot> {
  let response: Record<string, unknown>;
  try {
    response = object(await requestJson(SILICONFLOW_INFO, { headers: headers(auth) }, signal, false, readCode));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (error.code === SILICONFLOW_RETIRED_CODE || error.message.startsWith("HTTP 410")) throw new UsageError("unsupported", SILICONFLOW_RETIRED);
    // The key is checked before the retirement, so an invalid key still says so.
    if (error.code === "30014" || error.message.startsWith("HTTP 401")) throw new UsageError("missing-auth", "硅基流动拒绝此 API Key：请确认密钥有效，或重新 /login。");
    throw error;
  }
  const code = numeric(response.code);
  if (String(code) === SILICONFLOW_RETIRED_CODE) throw new UsageError("unsupported", SILICONFLOW_RETIRED);
  if (code !== undefined && code !== 20000 && code !== 0) throw new UsageError("error", "硅基流动返回业务失败状态。");
  const data = object(response.data);
  const metrics = compact([balance("账户总余额", data.totalBalance, "CNY"), balance("充值余额", data.chargeBalance, "CNY"), balance("赠送余额", data.balance, "CNY")]);
  if (!metrics.length) throw new UsageError("error", "硅基流动未返回可识别的余额。");
  return { metrics };
}

// ModelScope (魔搭) API-Inference. Calls are paid in 魔粒 (Magicube), per call by model tier.
// Endpoint and fields: modelscope.cn/.well-known/openapi.json, operation getBalance.
const MODELSCOPE_BALANCE = "https://modelscope.cn/openapi/v1/magicubes/balance";
/** Per-call cost by model tier, from the API-Inference limits page (2026-11). */
const MODELSCOPE_TIERS = [["轻量", 0.5], ["主流", 1], ["旗舰", 2]] as const;

export async function queryModelScope(auth: QueryAuth, signal: AbortSignal): Promise<Snapshot> {
  let response: Record<string, unknown>;
  try {
    response = object(await requestJson(MODELSCOPE_BALANCE, { headers: headers(auth) }, signal, false, readCode));
  } catch (error) {
    if (error instanceof UsageError && (error.code === "InvalidAuthentication" || /^HTTP 40[13]/.test(error.message)))
      throw new UsageError("missing-auth", "魔搭拒绝此访问令牌：请使用 https://modelscope.cn/my/myaccesstoken 创建的 Access Token，或重新 /login。");
    throw error;
  }
  if (response.success === false) {
    const code = readCode(response);
    throw new UsageError("error", `魔搭返回业务失败状态${code ? `（${code}）` : ""}。`, code);
  }
  const data = object(response.data);
  const available = numeric(data.available_balance);
  const frozen = numeric(data.frozen_amount);
  if (available === undefined) throw new UsageError("error", "魔搭未返回可识别的魔粒余额。");
  const notes: string[] = [];
  if (frozen) notes.push(`另有 ${frozen} 魔粒被进行中的任务预扣，任务结束后结算。`);
  const calls = MODELSCOPE_TIERS.map(([tier, cost]) => `${tier} ${Math.floor(available / cost)} 次`).join(" / ");
  notes.push(`API-Inference 按次扣魔粒：轻量 0.5、主流 1、旗舰 2 魔粒/次。按当前余额约可调用 ${calls}；各模型的档位见其模型页的「预计魔粒扣减」。`);
  return { metrics: [{ kind: "balance", label: "可用魔粒", remaining: available, unit: "魔粒" }], notes };
}
