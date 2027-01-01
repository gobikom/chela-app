import { PROVIDERS, type FailureClass, type Provider, type TurnFailureReason } from "../protocol";

/** The service of a model id, by its prefix (bridge/src/models.rs `Provider::for_id`). */
export function providerFor(model: string): Exclude<Provider, "other"> {
  const id = model.replace(/^chela\//, "");
  if (id.startsWith("agent/")) return "claude_code";
  if (id.startsWith("opencode/")) return "opencode";
  if (id.startsWith("grok-sub/")) return "grok";
  if (id.startsWith("chatgpt-codex/")) return "chatgpt";
  if (/^(gpt-|o[134]-)/.test(id)) return "openai";
  if (id.startsWith("glm-")) return "zai";
  if (id.startsWith("deepseek-")) return "deepseek";
  return "anthropic";
}

/**
 * Whether a task started on `start` can take `target` without a restart. The same rule as the host
 * (bridge/src/models.rs `switchable`), which checks it again; both are run on `switchable-cases.json`.
 */
export function switchable(start: string, target: string): boolean {
  if (target.startsWith("chela/")) return false;
  if (target === start) return true;
  const provider = providerFor(target);
  if (provider === "claude_code") return false;
  return provider === "grok" || provider === "chatgpt" || provider === providerFor(start);
}

const TOLD_BY_SWITCH: readonly TurnFailureReason[] = ["model_unavailable", "usage_limit", "network", "service_busy", "unknown"];

/**
 * Whether the notice of a changed model (Go back, Try again) says all there is to say about this failed reply, so its
 * own card is not shown as well. Not for a failure with a step of its own (sign in, install, shorten) or with details to report.
 */
export function toldBySwitch(reason: TurnFailureReason, detail: FailureClass | null | undefined): boolean {
  return !detail && TOLD_BY_SWITCH.includes(reason);
}

/** The company the chat is sent to: a sign-in and an API key of one company are the same company. */
export function companyOf(provider: Provider): Provider {
  return provider === "claude_code" ? "anthropic" : provider === "chatgpt" ? "openai" : provider;
}

/** A provider the UI has a name for. */
export const namedProvider = (provider: Provider): boolean => provider !== "other" && PROVIDERS.includes(provider);
