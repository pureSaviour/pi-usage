import { createHash, createHmac } from "node:crypto";
import type { QueryAuth } from "./auth.ts";
import { requestJson } from "./http.ts";
import { array, compact, numeric, object, quota, text, timestamp, UsageError, type Metric, type Snapshot } from "./types.ts";

/**
 * Volcengine control-plane queries for Ark (火山方舟). Inference API keys cannot
 * read plan quota or billing data: every query here is signed with an
 * AccessKey pair (Volcengine signature V4, HMAC-SHA256).
 */
export const VOLC_HOST = "open.volcengineapi.com";
const REGION = "cn-beijing";
const ARK_VERSION = "2024-01-01";
const BILLING_VERSION = "2022-01-01";
const MAX_PACKAGE_PAGES = 5;

export interface VolcCredentials { accessKeyId: string; secretAccessKey: string }
export interface SignInput {
  method: "GET" | "POST";
  service: string;
  region: string;
  query: Record<string, string>;
  body: string;
  contentType: string;
  credentials: VolcCredentials;
  now?: Date;
}

/** Env names, checked as pairs in this order. The first pair is what pi-more-modelist stores. */
export const VOLC_CREDENTIAL_ENV = [
  ["VOLCENGINE_ACCESS_KEY", "VOLCENGINE_SECRET_KEY"],
  ["VOLC_ACCESSKEY", "VOLC_SECRETKEY"],
] as const;

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const hmac = (key: Buffer | string, value: string) => createHmac("sha256", key).update(value, "utf8").digest();
// Same escaping as Go url.QueryEscape with "+" → "%20", which the Volcengine SDKs sign.
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function canonicalQuery(query: Record<string, string>): string {
  return Object.keys(query).sort().map(key => `${encode(key)}=${encode(query[key])}`).join("&");
}

/** Returns the headers to send. Host is signed but set by fetch from the URL. */
export function signVolc(input: SignInput): Record<string, string> {
  const xDate = (input.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = xDate.slice(0, 8);
  const bodyHash = sha256(input.body);
  const signedHeaders = "content-type;host;x-content-sha256;x-date";
  const canonical = [
    input.method, "/", canonicalQuery(input.query),
    `content-type:${input.contentType}\nhost:${VOLC_HOST}\nx-content-sha256:${bodyHash}\nx-date:${xDate}\n`,
    signedHeaders, bodyHash,
  ].join("\n");
  const scope = `${date}/${input.region}/${input.service}/request`;
  const stringToSign = ["HMAC-SHA256", xDate, scope, sha256(canonical)].join("\n");
  let key = hmac(input.credentials.secretAccessKey, date);
  for (const part of [input.region, input.service, "request"]) key = hmac(key, part);
  const signature = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
  return {
    "Content-Type": input.contentType,
    "X-Date": xDate,
    "X-Content-Sha256": bodyHash,
    Authorization: `HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** Prefer the pair stored with the Pi credential, then process env. Never mix sources. */
export function volcCredentials(auth: QueryAuth | undefined): VolcCredentials {
  for (const source of [auth?.env ?? {}, process.env]) {
    for (const [idName, secretName] of VOLC_CREDENTIAL_ENV) {
      const accessKeyId = source[idName]?.trim();
      const secretAccessKey = source[secretName]?.trim();
      if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey };
    }
  }
  throw new UsageError("missing-auth",
    "火山方舟余额与套餐用量只能用 AccessKey 查询，推理 API Key 不能代替。请重新 /login 并填写 AccessKey ID 与 Secret，或设置环境变量 VOLCENGINE_ACCESS_KEY / VOLCENGINE_SECRET_KEY。");
}

/** Error codes are short identifiers; messages may echo the AccessKey ID and are never shown. */
function errorCode(body: unknown): string | undefined {
  const root = object(body);
  const code = text(object(object(root.ResponseMetadata).Error).Code) ?? text(object(root.Error).Code);
  return code && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : undefined;
}

function explain(code: string, permission: string): UsageError {
  if (/signature|accesskey|invalidauthorization|unauthorized|authfailure|credential|invalidtoken/i.test(code))
    return new UsageError("missing-auth", `火山引擎拒绝了 AccessKey，错误码 ${code}。请检查 AccessKey ID / Secret 是否正确、未禁用，系统时间是否准确。`);
  if (/limit|throttl|toomany/i.test(code))
    return new UsageError("error", `查询被火山引擎限流，错误码 ${code}，请稍后再试。`);
  if (/accessdenied|forbidden|nopermission|notauthorized/i.test(code))
    return new UsageError("missing-auth", `AccessKey 缺少权限，错误码 ${code}。请为该子用户授予 ${permission}。`);
  return new UsageError("error", `火山引擎返回错误码 ${code}。`);
}

interface CallOptions { service: "ark" | "billing"; version: string; action: string; method: "GET" | "POST"; body?: unknown; permission: string }

async function call(credentials: VolcCredentials, options: CallOptions, signal: AbortSignal): Promise<Record<string, unknown>> {
  const query = { Action: options.action, Version: options.version };
  const body = options.method === "POST" ? JSON.stringify(options.body ?? {}) : "";
  const contentType = options.method === "POST" ? "application/json" : "application/x-www-form-urlencoded";
  const headers = { ...signVolc({ method: options.method, service: options.service, region: REGION, query, body, contentType, credentials }), Accept: "application/json" };
  let data: unknown;
  try {
    data = await requestJson(`https://${VOLC_HOST}/?${canonicalQuery(query)}`,
      { method: options.method, headers, body: options.method === "POST" ? body : undefined }, signal, false, errorCode);
  } catch (error) {
    if (error instanceof UsageError && error.code) throw explain(error.code, options.permission);
    throw error;
  }
  const code = errorCode(data);
  if (code) throw explain(code, options.permission);
  return object(object(data).Result);
}

/** ≤ 0 means "no active window" (e.g. a Coding Plan session window that has not started). */
function resetTime(value: unknown): string | undefined {
  const n = numeric(value);
  if (n !== undefined && n <= 0) return undefined;
  return timestamp(value);
}

const ARK_PERMISSION = "ArkReadOnlyAccess 方舟只读权限";
const BILLING_PERMISSION = "BillingCenterReadOnlyAccess 计费中心只读权限";
const LEVELS: Record<string, [number, string]> = {
  session: [0, "5 小时"], "5h": [0, "5 小时"], daily: [1, "每日"], day: [1, "每日"],
  weekly: [2, "每周"], week: [2, "每周"], "7d": [2, "每周"], monthly: [3, "每月"], month: [3, "每月"],
};

export async function queryVolcCodingPlan(auth: QueryAuth | undefined, signal: AbortSignal): Promise<Snapshot> {
  const result = await call(volcCredentials(auth), { service: "ark", version: ARK_VERSION, action: "GetCodingPlanUsage", method: "POST", permission: ARK_PERMISSION }, signal);
  const rows = array(result.QuotaUsage ?? result.Usages);
  const metrics = rows.map(value => {
    const row = object(value);
    const level = (text(row.Level) ?? text(row.Type) ?? text(row.Period) ?? "").toLowerCase();
    const [order, label] = LEVELS[level] ?? [9, level || "配额窗口"];
    const metric = quota(label, { usedPercent: numeric(row.Percent ?? row.UsedPercent ?? row.UsagePercent), resetAt: resetTime(row.ResetTimestamp ?? row.ResetTime) });
    return metric && { order, metric };
  }).filter(entry => entry !== undefined).sort((a, b) => a.order - b.order).map(entry => entry.metric);
  if (!metrics.length)
    throw new UsageError("unsupported", "GetCodingPlanUsage 没有返回用量窗口：此 AccessKey 所属账号可能没有订阅 Coding Plan。");
  return { metrics, plan: "Coding Plan", notes: ["火山方舟管控面接口；窗口按服务端返回展示，5 小时窗口从首次请求开始计时。"] };
}

const AFP_BUCKETS = [["AFPFiveHour", "5 小时"], ["AFPDaily", "每日"], ["AFPWeekly", "每周"], ["AFPMonthly", "每月"]] as const;

export async function queryVolcAgentPlan(auth: QueryAuth | undefined, signal: AbortSignal): Promise<Snapshot> {
  const result = await call(volcCredentials(auth), { service: "ark", version: ARK_VERSION, action: "GetAFPUsage", method: "POST",
    permission: `${ARK_PERMISSION}；团队版席位暂不支持此接口` }, signal);
  const metrics = compact(AFP_BUCKETS.map(([key, label]) => {
    const row = object(result[key]);
    const limit = numeric(row.Quota ?? row.Total);
    const usedPercent = numeric(row.Percent);
    // A zero or missing quota means the window is not part of this plan.
    if ((limit === undefined || limit <= 0) && usedPercent === undefined) return undefined;
    return quota(label, { used: numeric(row.Used), limit: limit && limit > 0 ? limit : undefined, usedPercent, unit: "AFP", resetAt: resetTime(row.ResetTime ?? row.ResetTimestamp) });
  }));
  if (!metrics.length)
    throw new UsageError("unsupported", "GetAFPUsage 没有返回额度窗口：此 AccessKey 所属账号可能没有订阅个人版 Agent Plan。");
  const tier = text(result.PlanType) ?? text(result.Tier);
  return { metrics, plan: tier ? `Agent Plan ${tier}` : "Agent Plan", notes: ["火山方舟管控面接口；AFP 是 Agent Plan 的额度单位，不是货币。"] };
}

const ARK_PACKAGE = /ark|方舟|doubao|豆包|模型|model|token/i;

interface Package { label: string; metric: Metric }
function readPackage(value: unknown): Package | undefined {
  const row = object(value);
  const fields = [row.Product, row.ProductName, row.ConfigurationName, row.InstanceName, row.Specification].map(text).filter(Boolean).join(" ");
  if (!ARK_PACKAGE.test(fields)) return undefined;
  const name = text(row.ConfigurationName) ?? text(row.Specification) ?? text(row.InstanceName) ?? text(row.InstanceNo) ?? "资源包";
  const metric = quota(`资源包 · ${name}`, {
    remaining: numeric(row.AvailableAmount), limit: numeric(row.TotalAmount), unit: text(row.Unit),
    expiresAt: timestamp(row.ExpiryTime),
  });
  return metric && { label: name, metric };
}

async function listPackages(credentials: VolcCredentials, signal: AbortSignal): Promise<{ packages: Package[]; skipped: number }> {
  const packages: Package[] = [];
  let skipped = 0;
  let nextToken = "";
  for (let page = 0; page < MAX_PACKAGE_PAGES; page++) {
    const result = await call(credentials, { service: "billing", version: BILLING_VERSION, action: "ListResourcePackages", method: "POST",
      body: { ResourceType: "Package", MaxResults: "20", NextToken: nextToken, Status: "Effective" }, permission: BILLING_PERMISSION }, signal);
    for (const row of array(result.List)) {
      const item = readPackage(row);
      if (item) packages.push(item); else skipped++;
    }
    nextToken = text(result.NextToken) ?? "";
    if (!nextToken) break;
  }
  // Group packages of the same model next to each other; keep service order inside a group.
  packages.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  return { packages, skipped };
}

function money(label: string, value: unknown): Metric | undefined {
  const remaining = numeric(value);
  return remaining === undefined ? undefined : { kind: "balance", label, remaining, unit: "CNY" };
}

export async function queryVolcArk(auth: QueryAuth | undefined, signal: AbortSignal): Promise<Snapshot> {
  const credentials = volcCredentials(auth);
  const [balance, packages] = await Promise.allSettled([
    call(credentials, { service: "billing", version: BILLING_VERSION, action: "QueryBalanceAcct", method: "GET", permission: BILLING_PERMISSION }, signal),
    listPackages(credentials, signal),
  ]);
  signal.throwIfAborted();
  if (balance.status === "rejected" && packages.status === "rejected") throw balance.reason;
  const metrics: Metric[] = [];
  const notes: string[] = [];
  if (balance.status === "fulfilled") {
    const data = balance.value;
    metrics.push(...compact([money("可用余额", data.AvailableBalance), money("现金余额", data.CashBalance)]));
    const credit = numeric(data.CreditLimit);
    if (credit && credit > 0) metrics.push({ kind: "balance", label: "信控额度", remaining: credit, unit: "CNY" });
    const frozen = numeric(data.FreezeAmount);
    if (frozen && frozen > 0) notes.push(`冻结金额 ${frozen} CNY，不可用于扣费。`);
    const arrears = numeric(data.ArrearsBalance);
    if (arrears && arrears > 0) notes.push(`账户欠费 ${arrears} CNY；欠费后未被资源包覆盖的模型会停止服务。`);
  } else notes.push(failure("账户余额", balance.reason));
  if (packages.status === "fulfilled") {
    metrics.push(...packages.value.packages.map(item => item.metric));
    if (!packages.value.packages.length) notes.push("没有生效中的方舟资源包。");
    if (packages.value.skipped) notes.push(`另有 ${packages.value.skipped} 个其他云产品资源包未显示。`);
  } else notes.push(failure("资源包", packages.reason));
  notes.push("资源包与免费推理额度按模型分别计算；免费额度未出现在列表中时，请在方舟控制台“开通管理”查看。");
  if (!metrics.length) throw balance.status === "rejected" ? balance.reason : new UsageError("error", "火山引擎未返回可识别的余额或资源包。");
  return { metrics, plan: "按量付费", notes };
}

function failure(what: string, reason: unknown): string {
  return `${what}查询失败：${reason instanceof UsageError ? reason.message : "网络或接口错误。"}`;
}
