import type { QueryAuth } from "./auth.ts";
import { requestJson } from "./http.ts";
import { array, numeric, object, text, timestamp, UsageError, type Metric, type Snapshot } from "./types.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WEEK = 7 * 24 * 3600;

function windowLabel(seconds: number): string {
  if (seconds === WEEK) return "周限额";
  return ([[86400, "天"], [3600, "小时"], [60, "分钟"], [1, "秒"]] as const).flatMap(([size, unit]) => {
    const count = Math.floor(seconds / size);
    seconds %= size;
    return count ? [`${count} ${unit}`] : [];
  }).join(" ");
}

function readWindows(group: Record<string, unknown>, prefix: string, now: number): Metric[] {
  // Slot names vary by plan; order by the reported duration, never by slot name.
  // Some additional limits use a single `window` instead of primary/secondary.
  const candidates = [group.primary_window ?? group.window, group.secondary_window];
  return candidates.flatMap((value, index) => {
    const window = object(value);
    const usedPercent = numeric(window.used_percent);
    if (usedPercent === undefined || usedPercent < 0) return [];

    const duration = numeric(window.limit_window_seconds) ?? 0;
    const seconds = Number.isSafeInteger(duration) && duration > 0 ? duration : Infinity;
    const absolute = numeric(window.reset_at) ?? 0;
    const relative = numeric(window.reset_after_seconds) ?? 0;
    const resetAt = (absolute > 0 ? timestamp(absolute, "seconds") : undefined) ??
      (relative > 0 ? timestamp(now + relative * 1000, "milliseconds") : undefined);
    const label = Number.isFinite(seconds) ? windowLabel(seconds)
      : `${index === 0 ? "主窗口" : "次窗口"} · 周期未提供`;
    const metric: Metric = { kind: "quota", label: prefix + label, usedPercent, resetAt };
    return [{ seconds, metric }];
  }).sort((a, b) => a.seconds - b.seconds).map(window => window.metric);
}

function blockedNote(group: Record<string, unknown>, name: string): string | undefined {
  if (group.limit_reached === true) return `${name}：服务端标记配额已耗尽。`;
  if (group.allowed === false) return `${name}：服务端标记当前不可用。`;
  return undefined;
}

export async function queryCodexUsage(auth: QueryAuth, signal: AbortSignal): Promise<Snapshot> {
  if (auth.openAIDirect)
    throw new UsageError("unsupported", "新 ChatGPT Plan Usage 令牌不能用于 Codex 额度接口。请使用 Pi 的 openai-codex 登录，或在 https://chatgpt.com/settings/usage 查看新授权用量。");
  if (!auth.oauth || auth.token.startsWith("sk-"))
    throw new UsageError("missing-auth", "Codex 配额需要 ChatGPT OAuth 凭据，不支持 API key；请在 Pi 的 /login 中选择 openai-codex。");
  const accountId = auth.accountId?.trim();
  if (!accountId || !/^[\w-]+$/.test(accountId))
    throw new UsageError("missing-auth", "Codex OAuth 凭据缺少有效的 ChatGPT Account ID；未发送查询，以免查到默认账户。请检查所选登录来源。");

  const data = object(await requestJson(USAGE_URL, { method: "GET", headers: {
    Authorization: `Bearer ${auth.token}`,
    "ChatGPT-Account-Id": accountId,
    Accept: "application/json",
  } }, signal));
  const now = Date.now();
  const rate = object(data.rate_limit);
  const metrics = readWindows(rate, "", now);
  const statusNotes: string[] = [];
  const mainStatus = blockedNote(rate, "Codex 订阅");
  if (mainStatus) statusNotes.push(mainStatus);

  for (const entry of array(data.additional_rate_limits)) {
    const row = object(entry);
    const group = object(row.rate_limit ?? row);
    const label = text(row.limit_name) ?? text(row.name) ?? text(row.metered_feature) ??
      text(row.label) ?? text(row.id) ?? text(row.limit_id) ?? "附加限额";
    metrics.push(...readWindows(group, `${label} · `, now));
    const status = blockedNote(group, label);
    if (status) statusNotes.push(status);
  }

  const credits = object(data.credits);
  const remaining = numeric(credits.balance);
  const unlimited = credits.unlimited === true;
  if (remaining !== undefined || unlimited)
    metrics.push({ kind: "quota", label: "额外积分", remaining, unlimited, unit: "credits" });

  if (!metrics.length && !statusNotes.length)
    throw new UsageError("error", "Codex 接口未返回可识别的额度或积分；未将缺失数据当作零或不限量。");
  return {
    metrics,
    plan: text(data.plan_type),
    notes: ["来自 Codex 非公开接口，不代表 ChatGPT 网页全部模型的消息限额。", ...statusNotes],
  };
}
