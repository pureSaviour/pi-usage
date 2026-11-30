import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { object, text } from "./types.ts";

/**
 * The physical model behind a routing virtual model.
 *
 * With a router such as pi-router, Pi's selected model is a virtual model
 * (`router/auto`, api "pi-virtual") that has no account of its own. The footer
 * and `/usage query` show the account of the model the router actually uses,
 * found without importing any router:
 *
 * 1. `pi-router:v1:routed`: pi-router announces each routing decision on Pi's
 *    event bus (pi-router docs/INTEGRATION.md). The latest one wins.
 * 2. Otherwise the branch's latest successful response from a physical model.
 *    This works with any router, and before the first announcement (startup,
 *    /reload, another branch).
 *
 * Nothing is persisted; a new session or branch forgets earlier announcements.
 */
export const ROUTED_CHANNEL = "pi-router:v1:routed";
export const VIRTUAL_API = "pi-virtual";

export const isVirtual = (model: { api: string } | undefined): boolean => (model?.api as string | undefined) === VIRTUAL_API;
export const modelKey = (model: { provider: string; id: string }): string => `${model.provider}/${model.id}`;

export interface Route {
  /** The physical model whose account is shown. */
  model: Model<Api>;
  /** "announced": a router's latest decision; "response": the branch's latest response. */
  source: "announced" | "response";
}

interface EventBusLike { on(channel: string, handler: (data: unknown) => void): unknown }
type RouteContext = Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">;

const ANNOUNCED_KEY = /^[^\x00-\x1f\x7f-\x9f/]+\/[^\x00-\x1f\x7f-\x9f]+$/;

/** Physical model of the latest successful assistant response on the branch. */
export function latestResponse(branch: readonly unknown[], models: readonly Model<Api>[]): Model<Api> | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = object(branch[i]);
    const message = object(entry.message);
    if (entry.type !== "message" || message.role !== "assistant" || message.api === VIRTUAL_API) continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;
    const provider = text(message.provider);
    const id = text(message.model);
    const model = provider && id ? models.find(m => m.provider === provider && m.id === id && !isVirtual(m)) : undefined;
    if (model) return model;
  }
  return undefined;
}

export class RouteTracker {
  private announced?: string;
  private readonly onChange: () => void;

  /** `onChange` runs synchronously inside the router's emit; it must only schedule work. */
  constructor(events: EventBusLike, onChange: () => void = () => {}) {
    this.onChange = onChange;
    events.on(ROUTED_CHANNEL, data => {
      const decision = object(data);
      const key = decision.version === 1 && typeof decision.model === "string" && decision.model.length <= 300 ? decision.model : undefined;
      if (!key || !ANNOUNCED_KEY.test(key) || key === this.announced) return;
      this.announced = key;
      try { this.onChange(); } catch { /* Observers cannot affect routing. */ }
    });
  }

  /** A new session or another branch: earlier announcements no longer describe it. */
  reset(): void { this.announced = undefined; }

  /** Undefined unless the selected model is virtual and a physical model is known. */
  resolve(ctx: RouteContext): Route | undefined {
    if (!isVirtual(ctx.model)) return undefined;
    const models = ctx.modelRegistry.getAll();
    const announced = this.announced && models.find(m => !isVirtual(m) && modelKey(m) === this.announced);
    if (announced) return { model: announced, source: "announced" };
    const response = latestResponse(ctx.sessionManager.getBranch(), models);
    return response ? { model: response, source: "response" } : undefined;
  }
}

/** One line for /usage views. No parentheses: the views strip them as asides. */
export function routeLine(route: Route): string {
  return `当前路由：${modelKey(route.model)} · ${route.source === "announced" ? "来自路由决策" : "来自最近一次响应"}`;
}
