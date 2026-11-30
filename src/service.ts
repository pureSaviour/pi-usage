import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isApiAccount, readCodexCliAuth, resolveAuth } from "./auth.ts";
import { BUILTINS, queryBuiltin, unsupported } from "./providers.ts";
import { queryCustom } from "./custom.ts";
import type { Hints } from "./integration.ts";
import { isVirtual, type Route } from "./route.ts";
import { UsageError, type Result } from "./types.ts";
import type { Account, Config } from "./config.ts";

const CODEX = "openai-codex";

const NO_HINTS: Hints = new Map();

/** Automatic accounts first, then enabled configured ones. Hints fill in adapters, never override config. */
export function accountsFor(config: Config, ctx: ExtensionContext, hints: Hints = NO_HINTS): Account[] {
  const configuredProviders = new Set(config.accounts.map(a => a.provider));
  const configuredIds = new Set(config.accounts.map(a => a.id));
  const all = ctx.modelRegistry.getAll();
  // A router's virtual model (e.g. router/auto) has no account of its own.
  const physical = new Set(all.filter(m => !isVirtual(m)).map(m => m.provider));
  const virtualOnly = new Set(all.filter(m => isVirtual(m) && !physical.has(m.provider)).map(m => m.provider));
  const providers = new Set([
    ...physical,
    ...ctx.modelRegistry.getRegisteredProviderIds(),
    ...(ctx.model && !isVirtual(ctx.model) ? [ctx.model.provider] : []),
    CODEX, // A Codex login can exist without any Codex models in the catalog.
  ]);
  const automatic: Account[] = [];
  for (const provider of providers) {
    if (virtualOnly.has(provider)) continue;
    if (configuredProviders.has(provider) || config.disabledProviders.includes(provider) || configuredIds.has(provider)) continue;
    if (!ctx.modelRegistry.getProviderAuthStatus(provider).configured) continue;
    const hint = hints.get(provider);
    automatic.push({ id: provider, provider, name: BUILTINS[provider]?.name ?? hint?.name ?? provider,
      ...(hint && hint.adapter !== provider ? { adapter: hint.adapter } : {}),
      ...(hint?.source ? { discoveredBy: hint.source } : {}) });
  }
  const configured = config.accounts.filter(a => a.enabled !== false).map(a => {
    const hint = hints.get(a.provider);
    return hint && a.adapter === undefined && !a.request && hint.adapter !== a.provider ? { ...a, adapter: hint.adapter } : a;
  });
  return [...automatic, ...configured];
}

function matchAccounts(accounts: Account[], provider: string, byAccountId = false): Account[] {
  const exact = accounts.find(a => a.id === provider && (byAccountId || a.provider === provider));
  return exact ? [exact] : accounts.filter(a => a.provider === provider);
}

/**
 * Without a target, the current account is the selected model's; under a
 * router, the routed physical model's. A virtual model with no known route has none.
 */
function selectAccounts(config: Config, ctx: ExtensionContext, target: string | undefined, hints: Hints, route: Route | undefined): Account[] {
  const model = target ? ctx.model : route?.model ?? ctx.model;
  if (!target && isVirtual(model)) return [];
  const provider = target || model?.provider;
  if (!provider) return [];
  const accounts = accountsFor(config, ctx, hints);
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
  const hint = hints.get(provider);
  return selected.length ? selected : [{ id: provider, provider, ...(hint ? { adapter: hint.adapter, name: hint.name } : {}) }];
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

/**
 * Shared entry point. The footer limits the same ordered query to its first account.
 * `providers` narrows an `all` query to those provider ids, for the query protocol.
 * `route` is the routed physical model when the selected model is virtual (src/route.ts).
 */
export async function queryUsage(config: Config, ctx: ExtensionContext, signal: AbortSignal,
  { target, firstOnly, hints = NO_HINTS, providers, route }: { target?: string; firstOnly?: boolean; hints?: Hints; providers?: ReadonlySet<string>; route?: Route } = {}): Promise<Result[]> {
  let selected = selectAccounts(config, ctx, target, hints, route);
  if (providers && target === "all") selected = selected.filter(a => providers.has(a.provider));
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
