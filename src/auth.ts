import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readStoredCredential, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Account } from "./config.ts";
import { numeric, object, text, UsageError } from "./types.ts";

export interface QueryAuth {
  token: string;
  oauth: boolean;
  accountId?: string;
  openAIDirect?: boolean;
  /**
   * Provider-scoped values from Pi's resolved auth (`AuthResult.env`), e.g. the
   * billing AccessKey pair a provider extension stored next to its API key.
   * Adapters read only the names they document; never log or render it.
   */
  env?: Readonly<Record<string, string>>;
}
function tokenClaims(token: string): Record<string, unknown> {
  // Routing hints only, not identity verification. Never log or expose claims.
  try { return object(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))); }
  catch { return {}; } // Opaque access tokens can still be resolved by their owning client.
}
function openAIMetadata(claims: Record<string, unknown>): Pick<QueryAuth, "accountId" | "openAIDirect"> {
  const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/) : [];
  return {
    accountId: text(object(claims["https://api.openai.com/auth"]).chatgpt_account_id),
    // Both OAuth flows can use the api.openai.com/v1 audience. Only the
    // direct-use scope (or the known Pi openai flow below) distinguishes them.
    openAIDirect: scopes.includes("chatgpt.tokens.use.direct"),
  };
}

/** Opt-in, read-only access. Leave refresh token rotation to the Codex CLI. */
export async function readCodexCliAuth(signal: AbortSignal): Promise<QueryAuth> {
  let data: Record<string, unknown>;
  try {
    const path = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
    data = object(JSON.parse(await readFile(path, { encoding: "utf8", signal })));
  } catch {
    signal.throwIfAborted();
    throw new UsageError("missing-auth", "未能读取 Codex CLI 的 auth.json；请检查 CODEX_HOME 和 Codex 的 ChatGPT 登录状态。");
  }
  const tokens = object(data.tokens);
  const token = text(tokens.access_token);
  if (!token || token.startsWith("sk-") || (data.auth_mode !== undefined && data.auth_mode !== "chatgpt"))
    throw new UsageError("missing-auth", "Codex CLI 未提供 ChatGPT OAuth 文件凭据；API key 和系统钥匙串不能用于此读取方式。");
  const claims = tokenClaims(token);
  const expireSeconds = numeric(claims.exp);
  if (expireSeconds !== undefined && expireSeconds <= Date.now() / 1000)
    throw new UsageError("missing-auth", "Codex CLI 的访问令牌已过期；请在 Codex CLI 中刷新登录或重新执行 codex login。");
  const metadata = openAIMetadata(claims);
  const storedId = text(tokens.account_id);
  if (storedId && metadata.accountId && storedId !== metadata.accountId)
    throw new UsageError("missing-auth", "Codex CLI 记录的账户与访问令牌不一致；未发送查询，请检查 CLI 登录。");
  return { ...metadata, token, oauth: true, accountId: storedId ?? metadata.accountId };
}
/** Offline auth kind check. Never resolves secrets or refreshes OAuth. */
export function isApiAccount(ctx: ExtensionContext, account: Account): boolean {
  if (account.authSource === "codex-cli") return false;
  if (account.tokenEnv) return true;
  if (account.request && !account.request.usePiAuth) return false;
  const status = ctx.modelRegistry.getProviderAuthStatus(account.provider);
  if (!status.configured) return false;
  // Respect the active source: a dormant stored OAuth login must not override
  // an environment/config key currently selected by Pi.
  if (status.source !== "stored")
    return ["environment", "models_json_key", "models_json_command"].includes(status.source ?? "");
  try { return readStoredCredential(account.provider)?.type === "api_key"; }
  catch { return false; }
}
export async function resolveAuth(ctx: ExtensionContext, provider: string, tokenEnv?: string): Promise<QueryAuth> {
  if (tokenEnv) {
    const token = process.env[tokenEnv];
    if (!token) throw new UsageError("missing-auth", `请设置环境变量 ${tokenEnv}。`);
    const metadata = openAIMetadata(tokenClaims(token));
    return { token, oauth: Boolean(metadata.openAIDirect || metadata.accountId || token.startsWith("sk-ant-oat")), ...metadata };
  }
  let resolved;
  try { resolved = await ctx.modelRegistry.getProviderAuth(provider); }
  catch { throw new UsageError("missing-auth", "Pi 认证解析或刷新失败，请重新 /login 对应提供商。"); }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(resolved?.auth.headers ?? {})) {
    if (typeof value === "string") headers[key] = value;
  }
  const bearer = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  let token = resolved?.auth.apiKey || bearer?.replace(/^Bearer\s+/i, "") || "";
  const oauth = resolved?.source === "OAuth";
  // Copilot inference uses a short-lived Copilot token. The usage API requires
  // the original GitHub token, stored by Pi as the OAuth refresh credential.
  if (provider === "github-copilot" && oauth) {
    const stored = readStoredCredential(provider);
    if (stored?.type === "oauth") {
      if (text(stored.enterpriseUrl))
        throw new UsageError("unsupported", "Copilot Enterprise 自定义域名请使用 HTTP 自定义查询配置。");
      token = stored.refresh;
    }
  }
  if (!token) throw new UsageError("missing-auth", `未找到 ${provider} 的可用凭据，请先 /login 或配置 tokenEnv。`);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(resolved?.env ?? {})) if (typeof value === "string" && value) env[key] = value;
  const metadata = openAIMetadata(tokenClaims(token));
  if (provider === "openai-codex" && oauth && !metadata.accountId && !metadata.openAIDirect) {
    // Use stored metadata only when it belongs to the exact resolved access token.
    // Never pair a refreshed token or another account with an unrelated account ID.
    try {
      const stored = readStoredCredential(provider);
      if (stored?.type === "oauth" && stored.access === token) metadata.accountId = text(stored.accountId);
    } catch { /* No safe account ID fallback. */ }
  }
  return { token, oauth, ...metadata, ...(Object.keys(env).length ? { env } : {}),
    // Current Pi's openai OAuth flow is the direct API grant. This fallback
    // also covers opaque access tokens without inspecting stored credentials.
    ...(provider === "openai" && oauth ? { openAIDirect: true } : {}),
  };
}
