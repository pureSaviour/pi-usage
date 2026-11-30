import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configPath, loadConfig } from "./config.ts";
import { accountsFor, queryUsage } from "./service.ts";
import { UsageStatus } from "./status.ts";
import { emptyUsage, summarizeSessionUsage } from "./session.ts";
import { BUILTINS } from "./providers.ts";
import { renderResults, safe, withoutParentheses } from "./render.ts";
import { showDetails } from "./details.ts";
import { UsageError } from "./types.ts";
import { discoverHints } from "./integration.ts";
import { answerQueries, SessionGate } from "./query.ts";
import { isVirtual, RouteTracker, routeLine } from "./route.ts";

const HELP = [
  "pi-usage",
  "/usage                 开关当前会话的底部余额状态栏",
  "/usage on | off        显式开启 / 关闭状态栏",
  "/usage refresh         立即刷新已开启的状态栏",
  "/usage query           查询当前模型对应账户的详情，与状态栏同源；用路由模型时查询它路由到的模型",
  "/usage all             查询全部已配置账户，最多 4 路并发",
  "/usage <账户ID/提供商>   查询指定账户或提供商",
  "/usage list            列出账户与内置适配器",
  "/usage clear           取消详细查询并清除提示",
  "/usage help            显示帮助和配置文件路径",
  "",
  "状态栏默认关闭，仅当前会话生效；开启/切换模型时查询，回复结束后最短 60 秒刷新。",
  "选中 pi-router 等路由虚拟模型时，状态栏以 ⇄ 开头，显示实际路由到的供应商；路由换到其他供应商时立即刷新。",
  "不发送模型请求、不定时轮询、不持久化查询结果；状态栏不会替换 Pi 默认 footer。",
  "详细结果在可滚动面板中查看；方向键滚动、翻页键翻页、Enter/Esc 关闭。",
  "RPC 通过通知返回完整结果；无 UI 模式输出到 stderr。",
];
function show(ctx: ExtensionContext, lines: string[]): void {
  lines = lines.map(withoutParentheses);
  if (ctx.mode === "tui") ctx.ui.setWidget("pi-usage", lines);
  else if (ctx.hasUI) ctx.ui.notify(lines.join("\n"), "info");
  else process.stderr.write(lines.join("\n") + "\n");
}
export default function piUsage(pi: ExtensionAPI): void {
  let active: AbortController | undefined;
  let lifetime = new AbortController();
  // Asked fresh for every query: extensions may load, reload, or unload at any time.
  const hints = () => discoverHints(pi.events);
  // Context of the live session, for queries other extensions send over the event bus.
  const session = new SessionGate<ExtensionContext>();
  // Under a router's virtual model, follow the physical model it routes to (src/route.ts).
  // A new routed provider refreshes the footer at once; the router is never imported.
  const route = new RouteTracker(pi.events, () => { if (session.value) void status.refresh(session.value); });
  const status = new UsageStatus(hints, ctx => route.resolve(ctx));
  answerQueries(pi.events, {
    async run(providers, signal) {
      // A query sent during startup may arrive before session_start below has run.
      const ctx = await session.wait(signal, 5000);
      if (!ctx) throw new Error("pi-usage has no active session.");
      const config = await loadConfig();
      return queryUsage(config, ctx, AbortSignal.any([lifetime.signal, signal]), { target: "all", hints: hints(), providers });
    },
    session: () => session.value ? summarizeSessionUsage(session.value.sessionManager.getBranch()) : new Map(),
  });
  pi.on("session_start", (_event, ctx) => {
    lifetime.abort();
    lifetime = new AbortController(); active = undefined;
    session.open(ctx);
    route.reset();
    status.stop(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    lifetime.abort(); active = undefined;
    session.close();
    route.reset();
    status.stop(ctx);
  });
  // Another branch: its own latest response names the routed model until the next decision.
  pi.on("session_tree", (_event, ctx) => {
    route.reset();
    void status.refresh(ctx);
  });
  // Start async queries without delaying model selection or agent event dispatch.
  pi.on("model_select", (_event, ctx) => { void status.refresh(ctx, true); });
  pi.on("agent_settled", (_event, ctx) => { void status.refresh(ctx); });
  pi.registerCommand("usage", {
    description: "开关底部余额状态栏；/usage [on|off|refresh|query|all|账户ID|list|help|clear]",
    getArgumentCompletions: prefix => {
      const items = ["on", "off", "refresh", "query", "all", "list", "help", "clear", ...Object.keys(BUILTINS)];
      return items.filter(item => item.startsWith(prefix)).map(value => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const command = args.trim();
      if (!command || command === "on" || command === "off" || command === "refresh") {
        if (!ctx.hasUI) { show(ctx, ["状态栏需要交互式 UI；无 UI 查询请使用 /usage query。"]); return; }
        if (command === "refresh") {
          if (!status.enabled) ctx.ui.notify("余额状态栏尚未开启，请先输入 /usage。", "info");
          else void status.refresh(ctx, true);
          return;
        }
        const enabled = command === "on" || (!command && !status.enabled);
        status.setEnabled(ctx, enabled);
        ctx.ui.notify(enabled ? "余额状态栏已开启；/usage 可关闭。" : "余额状态栏已关闭。", "info");
        return;
      }
      if (command === "clear") {
        active?.abort(); active = undefined;
        if (ctx.hasUI) ctx.ui.setWidget("pi-usage", undefined);
        return;
      }
      if (active) {
        if (ctx.hasUI) ctx.ui.notify("pi-usage 正在查询，请等待当前查询完成。", "warning");
        return;
      }
      const controller = new AbortController();
      active = controller;
      const signal = AbortSignal.any([lifetime.signal, controller.signal]);
      try {
        if (command === "help") {
          await showDetails(ctx, [...HELP, "", `用户配置：${safe(configPath())}`], signal);
          return;
        }
        const config = await loadConfig();
        if (signal.aborted) return;
        // Only the current-account view follows a router; explicit targets and `all` do not.
        const routed = command === "query" || command === "list" ? route.resolve(ctx) : undefined;
        if (command === "list") {
          const accounts = accountsFor(config, ctx, hints());
          await showDetails(ctx, ["pi-usage · 账户", ...(routed ? [`  ${safe(routeLine(routed))}`] : []), ...accounts.map(a => `  ${safe(a.id)} → ${safe(a.provider)}${a.request ? " · 自定义 HTTP" : a.authSource === "codex-cli" ? " · Codex CLI" : BUILTINS[a.adapter ?? a.provider] ? (a.adapter && a.adapter !== a.provider ? ` · 适配器 ${safe(a.adapter)}` : "") : " · 暂无内置查询"}${a.discoveredBy ? ` · 由 ${safe(a.discoveredBy)} 声明` : ""}`),
            "", "内置适配器，* 表示实验性或非公开查询接口：",
            ...Object.entries(BUILTINS).map(([id, info]) => `  ${id}${info.experimental ? " *" : ""}`),
            "", `配置文件：${safe(configPath())}`, "多个自定义账户可使用不同 id、相同 provider。"], signal);
          return;
        }
        show(ctx, ["pi-usage · 正在查询账户…"]);
        const results = await queryUsage(config, ctx, signal, { target: command === "query" ? undefined : command, hints: hints(), route: routed });
        if (signal.aborted) return;
        if (!results.length) {
          show(ctx, command === "query" && isVirtual(ctx.model) && !routed
            ? ["pi-usage：当前模型是路由用的虚拟模型，还没有路由到具体模型。发送一次请求后再查询，或用 /usage all 查看全部账户。"]
            : ["pi-usage：没有可查询账户。请先 /login、选择模型，或添加用户级配置。", `配置文件：${safe(configPath())}`, "/usage list 查看账户；/usage help 查看帮助。"]);
          return;
        }
        if (results.some(result => result.auth === "api")) {
          const usage = summarizeSessionUsage(ctx.sessionManager.getBranch());
          for (const result of results)
            if (result.auth === "api") result.sessionUsage = usage.get(result.provider) ?? emptyUsage();
        }
        const lines = renderResults(results);
        if (routed) lines.splice(1, 0, safe(routeLine(routed)));
        await showDetails(ctx, lines, signal);
      } catch (error) {
        if (!signal.aborted) show(ctx, [`pi-usage：${safe(error instanceof UsageError ? error.message : "配置读取或查询初始化失败；未显示原始异常以保护凭据。")}`]);
      } finally { if (active === controller) active = undefined; }
    },
  });
}
