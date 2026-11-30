import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { queryUsage } from "./service.ts";
import { renderFooter } from "./render.ts";
import type { Hints } from "./integration.ts";
import { isVirtual, modelKey, type Route } from "./route.ts";

const STATUS_KEY = "pi-usage";
const MIN_REFRESH_MS = 60_000;
/** Marks a footer that follows a router's physical model rather than the selected one. */
export const ROUTED_MARK = "⇄ ";

/** Session-local, event-driven footer. No timers or persistent account data. */
export class UsageStatus {
  enabled = false;
  private pending?: AbortController;
  private lastAttempt = 0;
  private modelKey = "";
  private readonly discover: () => Hints;
  private readonly route: (ctx: ExtensionContext) => Route | undefined;

  constructor(discover: () => Hints = () => new Map(), route: (ctx: ExtensionContext) => Route | undefined = () => undefined) {
    this.discover = discover;
    this.route = route;
  }

  stop(ctx: ExtensionContext): void {
    this.enabled = false;
    this.pending?.abort();
    this.pending = undefined;
    this.lastAttempt = 0;
    this.modelKey = "";
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  }

  setEnabled(ctx: ExtensionContext, enabled: boolean): void {
    if (!enabled) { this.stop(ctx); return; }
    this.enabled = true;
    void this.refresh(ctx, true);
  }

  async refresh(ctx: ExtensionContext, force = false): Promise<void> {
    if (!this.enabled || !ctx.hasUI) return;
    const model = ctx.model;
    const route = this.route(ctx);
    // Under a router the account is the routed provider's: a switch between that
    // provider's models is the same account and waits for the usual interval.
    const key = route ? `route:${route.model.provider}` : model ? modelKey(model) : "";
    if (!force && key === this.modelKey && (this.pending || Date.now() - this.lastAttempt < MIN_REFRESH_MS)) return;

    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    this.modelKey = key;
    this.lastAttempt = Date.now();
    const current = () => this.enabled && this.pending === controller && !controller.signal.aborted;
    const mark = route ? ROUTED_MARK : "";
    const show = (message: string) => {
      if (current()) ctx.ui.setStatus(STATUS_KEY, message);
    };
    try {
      if (!model) { show("请先选择模型"); return; }
      if (isVirtual(model) && !route) { show(`${ROUTED_MARK}等待路由到具体模型`); return; }
      show(`${mark}余额查询中…`);
      const config = await loadConfig();
      if (!current()) return;
      const [result] = await queryUsage(config, ctx, controller.signal, { firstOnly: true, hints: this.discover(), route });
      show(result ? mark + renderFooter(result) : "查询账户已禁用或未配置");
    } catch {
      // Raw exceptions may contain credentials. Details remain in the explicit query command.
      show("配置或查询失败 · /usage query 查看");
    } finally {
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
