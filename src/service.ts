import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isApiAccount, readCodexCliAuth, resolveAuth } from "./auth.ts";
import { BUILTINS, queryBuiltin, unsupported } from "./providers.ts";
import { queryCustom } from "./custom.ts";
import { UsageError, type Result } from "./types.ts";
import type { Account, Config } from "./config.ts";

const CODEX = "openai-codex";

export function accountsFor(config: Config, ctx: ExtensionContext): Account[] {
  const configuredProviders = new Set(config.accounts.map(a => a.provider));
  const configuredIds = new Set(config.accounts.map(a => a.id));
  const providers = new Set([
    ...ctx.modelRegistry.getAll().map(m => m.provider),
    ...ctx.modelRegistry.getRegisteredProviderIds(),
    ...(ctx.model ? [ctx.model.provider] : []),
    CODEX, // A Codex login can exist without any Codex models in the catalog.
  ]);
  const automatic: Account[] = [];
  for (const provider of providers) {
    if (configuredProviders.has(provider) || config.disabledProviders.includes(provider) || configuredIds.has(provider)) continue;
    if (ctx.modelRegistry.getProviderAuthStatus(provider).configured)
      automatic.push({ id: provider, provider, name: BUILTINS[provider]?.name ?? provider });
  }
  return [...automatic, ...config.accounts.filter(a => a.enabled !== false)];
}

function matchAccounts(accounts: Account[], provider: string, byAccountId = false): Account[] {
  const exact = accounts.find(a => a.id === provider && (byAccountId || a.provider === provider));
  return exact ? [exact] : accounts.filter(a => a.provider === provider);
}

function selectAccounts(config: Config, ctx: ExtensionContext, target?: string): Account[] {
  const model = ctx.model;
  const provider = target || model?.provider;
  if (!provider) return [];
  const accounts = accountsFor(config, ctx);
  if (target === "all") return accounts;

  const selected = matchAccounts(accounts, provider, Boolean(target));
  const configured = config.accounts.some(a => a.provider === provider);
  if (!selected.length && (configured || config.disabledProviders.includes(provider) || config.accounts.some(a => a.id === provider))) return [];

  // Current OpenAI ChatGPT subscription queries can show a separately configured
  // Codex account. All views use the same order and the selected account owns
  // both its credentials and adapter. An explicit OpenAI query never switches.
  if (!target && model?.provider === "openai" && !configured && ctx.modelRegistry.isUsingOAuth(model)) {
    const codex = matchAccounts(accounts, CODEX);
    if (codex.length) return codex;
  }
  // Explain missing auth or unsupported queries rather than silently omitting them.
  return selected.length ? selected : [{ id: provider, provider }];
}

async function queryAccount(account: Account, config: Config, ctx: ExtensionContext, shutdown: AbortSignal): Promise<Result> {
  const adapter = account.adapter ?? account.provider;
  const result = {
    provider: account.provider,
    name: account.name ?? BUILTINS[adapter]?.name ?? account.id,
    auth: undefined as Result["auth"],
  };
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(config.timeoutMs)]);
  let onAbort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new UsageError("error", "查询超时或已取消。"));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const query = async () => {
      if (!account.request && !BUILTINS[adapter]) return unsupported(adapter);
      const auth = account.authSource === "codex-cli" ? await readCodexCliAuth(signal)
        : !account.request || account.request.usePiAuth || account.tokenEnv
          ? await resolveAuth(ctx, account.provider, account.tokenEnv) : undefined;
      signal.throwIfAborted();
      if (auth) result.auth = auth.oauth ? "oauth" : "api";
      return account.request ? queryCustom(account, auth, signal) : queryBuiltin(adapter, auth!, signal);
    };
    const snapshot = await Promise.race([query(), cancelled]);
    return { ...result, status: "ok", snapshot, checkedAt: new Date().toISOString() };
  } catch (error) {
    // Offline fallback only; never refresh auth a second time after a failure.
    if (!result.auth && isApiAccount(ctx, account)) result.auth = "api";
    return { ...result, status: error instanceof UsageError ? error.status : "error",
      message: error instanceof UsageError ? error.message : "查询失败；请检查配置与认证（为保护凭据，不显示原始异常）。",
      checkedAt: new Date().toISOString() };
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Shared entry point. The footer limits the same ordered query to its first account. */
export async function queryUsage(config: Config, ctx: ExtensionContext, signal: AbortSignal,
  { target, firstOnly }: { target?: string; firstOnly?: boolean } = {}): Promise<Result[]> {
  const selected = selectAccounts(config, ctx, target);
  const accounts = firstOnly ? selected.slice(0, 1) : selected;
  const results: Result[] = new Array(accounts.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, accounts.length) }, async () => {
    while (next < accounts.length && !signal.aborted) {
      const index = next++;
      results[index] = await queryAccount(accounts[index], config, ctx, signal);
    }
  }));
  return results.filter(Boolean);
}
