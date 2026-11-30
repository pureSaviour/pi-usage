import { BUILTINS } from "./providers.ts";

/**
 * Provider integration protocol, version 1 (docs/INTEGRATION.md).
 *
 * Before each query pi-usage emits one discover request on Pi's shared event
 * bus. Extensions that registered providers answer synchronously with hints
 * that map their provider ids to built-in adapters. Nothing is cached, so the
 * order in which extensions load, reload, or unload does not matter, and
 * neither side imports the other.
 */
export const DISCOVER_CHANNEL = "pi-usage:v1:discover";

export interface UsageHint {
  /** Pi provider id registered by the answering extension. */
  provider: string;
  /** Built-in pi-usage adapter that knows this provider's balance or quota API. */
  adapter: string;
  /** Display name for the discovered account. */
  name?: string;
  /** Name of the answering extension, shown by /usage list. */
  source?: string;
}

export interface DiscoverRequest {
  readonly version: 1;
  /** Adapters this pi-usage build supports, for feature detection. */
  readonly adapters: readonly string[];
  /** Call synchronously inside the handler; later calls are ignored. */
  register(hint: UsageHint): void;
}

export type Hints = ReadonlyMap<string, UsageHint>;
interface EventEmitterLike { emit(channel: string, data: unknown): void }

const label = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(value) ? value.trim().slice(0, max) : undefined;

function sanitize(value: unknown): UsageHint | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const provider = label(raw.provider, 100);
  const adapter = label(raw.adapter, 100);
  if (!provider || provider !== raw.provider || !adapter || !Object.hasOwn(BUILTINS, adapter)) return undefined;
  // A built-in provider's credentials only ever go to its own adapter.
  if (Object.hasOwn(BUILTINS, provider) && provider !== adapter) return undefined;
  return { provider, adapter, name: label(raw.name, 60), source: label(raw.source, 60) };
}

export function discoverHints(events: EventEmitterLike | undefined): Map<string, UsageHint> {
  const hints = new Map<string, UsageHint>();
  if (!events) return hints;
  let open = true;
  const request: DiscoverRequest = Object.freeze({
    version: 1 as const,
    adapters: Object.freeze(Object.keys(BUILTINS)),
    register(hint: UsageHint) {
      if (!open) return;
      const valid = sanitize(hint);
      if (valid && !hints.has(valid.provider)) hints.set(valid.provider, valid);
    },
  });
  try { events.emit(DISCOVER_CHANNEL, request); }
  catch { /* A faulty listener must not break balance queries. */ }
  open = false;
  return hints;
}
