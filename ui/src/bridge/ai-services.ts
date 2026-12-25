import { desktopInvoke } from "./desktop";
import type { Provider } from "../protocol";

/**
 * Settings › AI services, desktop only (`ai_services` in desktop/src-tauri/src/ai_services.rs). API keys live in one per-user file
 * (`api-keys.json`, owner-only): the page sends a key ONCE (`saveKey`) and never gets it back, only the provider and its last four characters.
 * It reads a closed reply; anything else is `failed`. Nothing here keeps a key in a module variable, a store or a log, and
 * chela's own text never reaches the page (rule #21): results are fixed words that the UI maps to fixed i18n text.
 */

export const KEY_PROVIDERS = ["anthropic", "openai", "deepseek", "opencode"] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

export const SERVICE_STATES = ["signed_in", "needs_sign_in", "key_saved", "set_outside", "not_set_up", "unknown"] as const;
export type ServiceState = (typeof SERVICE_STATES)[number];

export const TEST_RESULTS = ["works", "key_rejected", "not_signed_in", "unreachable", "credential_unreadable", "service_error", "service_rejected", "model_not_testable", "timeout", "not_run"] as const;
export type TestResult = (typeof TEST_RESULTS)[number];

export const KEY_PROBLEMS = ["invalid", "store_failed", "store_unreadable", "unsupported"] as const;
export type KeyProblem = (typeof KEY_PROBLEMS)[number];

/** A one-time fact beside the keys: a key an earlier version saved in the Keychain could not be moved into the file. */
export const KEY_NOTICES = ["keychain_move_failed"] as const;
export type KeyNotice = (typeof KEY_NOTICES)[number];

/** Why a model could not be turned on or off (the host's closed list). */
export const MODEL_PROBLEMS = ["not_offered", "invalid_id", "full", "not_saved", "not_available"] as const;
export type ModelProblem = (typeof MODEL_PROBLEMS)[number];

/**
 * The services with an Add a model control (#491): OpenCode (a key), Claude Code (no key, no listing, no Test), and Grok and ChatGPT
 * (their subscription sign-in, no key and no listing; a model is added by id and tested on its own row).
 */
export const MODEL_PROVIDERS = ["opencode", "claude_code", "grok", "chatgpt"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
/** The id prefix that routes a model to its service. */
export const MODEL_PREFIX: Record<ModelProvider, string> = { opencode: "opencode/", claude_code: "agent/", grok: "grok-sub/", chatgpt: "chatgpt-codex/" };
/** The model services that have no key: ready when the person is signed in (the status says so), else the card asks them to sign in. */
export const SIGN_IN_PROVIDERS: readonly ModelProvider[] = ["grok", "chatgpt"];
/** The services whose models are tested one by one, from each model's own row (not from the card's header). */
export const ROW_TEST_PROVIDERS: readonly Provider[] = ["opencode", "grok", "chatgpt"];

/** `busy`: another check is running. `unavailable`: no chela yet. `unsupported`: this chela is too old for it. `failed`: anything else. */
export type Refusal = "busy" | "unavailable" | "unsupported" | "failed";

export type AiStatus = {
  /** This build can keep keys (macOS desktop). `false`: show today's screen. */
  keys: boolean;
  /** This chela (1.56.0 or later) reports status and can be tested. */
  checkable: boolean;
  /** `services` is from a status check that ran now. `false`: it could not run yet, so only saved keys are marked. */
  live: boolean;
  services: Partial<Record<Provider, ServiceState>>;
  /** Saved keys: only the last four characters (or `null` for a short key). */
  saved: Partial<Record<KeyProvider, string | null>>;
  /** A key file problem from this read. */
  problem: KeyProblem | null;
  /** A one-time fact about moving an earlier version's Keychain keys into the file. */
  notice: KeyNotice | null;
  /** The models a card can turn on (#486, #491): the built-in suggestions, which ids are on, and whether the service is ready (OpenCode: the host's own key check, saved or in the environment, whatever chela's status says; Claude Code: always). A row can have no suggestions left and still matter: ids added by hand, or a live list to fetch. */
  models: Partial<Record<ModelProvider, { addable: string[]; added: string[]; keyPresent: boolean }>>;
};

/** True inside the desktop shell, the only place keys can be kept. */
export function canManageKeys(): boolean {
  return desktopInvoke() !== undefined;
}

let capability: Promise<boolean> | null = null;
/**
 * Whether the host manages keys (macOS desktop), asked once per window and kept. The host answers it without running a probe or
 * taking the Test slot, so any part of the page may use it (an error card does); an unanswered or failed ask is asked again later.
 */
export function hostManagesKeys(): Promise<boolean> {
  if (!canManageKeys()) return Promise.resolve(false);
  capability ??= call({ action: "capability" }).then((reply) => {
    const yes = outcomeOf(reply) === "capability" && reply?.keys === true;
    if (outcomeOf(reply) === "capability") known = yes;
    else capability = null;
    return yes;
  });
  return capability;
}
/** Forgets the kept answer (tests; the host never changes within a window). */
export function resetHostCapability(): void {
  capability = null;
  known = null;
}
let known: boolean | null = null;
/** The kept answer, if the host has given one. */
export const hostKeysKnown = (): boolean | null => known;

async function call(request: { action: string; [key: string]: unknown }): Promise<Record<string, unknown> | null> {
  const invoke = desktopInvoke();
  if (!invoke) return null;
  try {
    const reply = await invoke("ai_services", { request });
    return typeof reply === "object" && reply !== null && typeof (reply as { outcome?: unknown }).outcome === "string" ? (reply as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const outcomeOf = (reply: Record<string, unknown> | null): string => (reply === null ? "failed" : String(reply.outcome));
const refusal = (outcome: string): Refusal => (outcome === "busy" || outcome === "unavailable" || outcome === "unsupported" ? outcome : "failed");
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null => (list as readonly unknown[]).includes(value) ? (value as T) : null;
const LAST4 = /^[\x21-\x7E]{4}$/;
/** A model id as the host sends it: the bridge's id syntax (`models.rs check`) without the checks the host already made. */
const MODEL_ID = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const modelIds = (value: unknown, provider?: ModelProvider): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && MODEL_ID.test(id) && (provider === undefined || id.startsWith(MODEL_PREFIX[provider]))) : [];

/**
 * The page's own check of a typed id, before anything is sent: the service's prefix, then a letter or digit, then the id characters,
 * at most 128 bytes, no empty segment (`//`) and no `..` segment. The same rule as the host's `models::addable_id` (the tests run both
 * sides on the same cases); the host decides.
 */
export function idRule(provider: ModelProvider, id: string): boolean {
  const prefix = MODEL_PREFIX[provider];
  return id.startsWith(prefix) && id.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(id.slice(prefix.length)) && !id.includes("//") && !id.split("/").includes("..");
}

/** The rule an id breaks, first one found: its prefix, its characters, its first character after the prefix, its length. Only the words depend on it; the host decides. */
export const ID_PROBLEMS = ["id_prefix", "id_chars", "id_first", "id_length", "id_path"] as const;
export type IdProblem = (typeof ID_PROBLEMS)[number];
export function idProblem(provider: ModelProvider, id: string): { rule: IdProblem; count: number } | null {
  const prefix = MODEL_PREFIX[provider];
  const count = id.length;
  if (!id.startsWith(prefix)) return { rule: "id_prefix", count };
  if (!/^[A-Za-z0-9._:/@+-]*$/.test(id)) return { rule: "id_chars", count };
  if (!/^[A-Za-z0-9]/.test(id.slice(prefix.length))) return { rule: "id_first", count };
  if (count > 128) return { rule: "id_length", count };
  if (id.includes("//") || id.split("/").includes("..")) return { rule: "id_path", count };
  return null;
}
const PROVIDERS: readonly Provider[] = ["claude_code", "anthropic", "chatgpt", "openai", "grok", "zai", "deepseek", "opencode"];

/** Reads the status, or the refusal when the host did not answer one (no host, a refusal, or a reply of another shape). */
export async function aiStatus(wait = false): Promise<AiStatus | Refusal> {
  // `wait`: if a Test is running, the host holds this answer until it has ended and then checks live.
  const reply = await call({ action: "status", wait });
  if (outcomeOf(reply) !== "status" || reply === null) return refusal(outcomeOf(reply));
  const services: AiStatus["services"] = {};
  for (const item of Array.isArray(reply.services) ? reply.services : []) {
    const row = item as { provider?: unknown; state?: unknown };
    const provider = oneOf(PROVIDERS, row?.provider);
    const state = oneOf(SERVICE_STATES, row?.state);
    if (provider !== null && state !== null) services[provider] = state;
  }
  const saved: AiStatus["saved"] = {};
  for (const item of Array.isArray(reply.saved) ? reply.saved : []) {
    const row = item as { provider?: unknown; last4?: unknown };
    const provider = oneOf(KEY_PROVIDERS, row?.provider);
    if (provider !== null) saved[provider] = typeof row.last4 === "string" && LAST4.test(row.last4) ? row.last4 : null;
  }
  const models: AiStatus["models"] = {};
  for (const item of Array.isArray(reply.models) ? reply.models : []) {
    const row = item as { provider?: unknown; addable?: unknown; added?: unknown; key_present?: unknown };
    const provider = oneOf(MODEL_PROVIDERS, row?.provider);
    // The host always sends a row for each of its model services (OpenCode, Claude Code, Grok, ChatGPT), even with nothing left to suggest.
    if (provider !== null) models[provider] = { addable: modelIds(row.addable, provider), added: modelIds(row.added, provider), keyPresent: row.key_present === true };
  }
  return {
    keys: reply.keys === true,
    checkable: reply.checkable === true,
    live: reply.live !== false,
    services,
    saved,
    problem: oneOf(KEY_PROBLEMS, reply.problem),
    notice: oneOf(KEY_NOTICES, reply.notice),
    models,
  };
}

export type SaveResult = { kind: "saved"; last4: string | null } | { kind: "refused"; problem: KeyProblem } | { kind: Refusal };

/** Sends the key to the host, once. The caller clears its input right after this settles; nothing is kept here. */
export async function saveKey(provider: KeyProvider, key: string): Promise<SaveResult> {
  const reply = await call({ action: "save", provider, key });
  const outcome = outcomeOf(reply);
  if (reply !== null && outcome === "saved") return { kind: "saved", last4: typeof reply.last4 === "string" && LAST4.test(reply.last4) ? reply.last4 : null };
  if (reply !== null && outcome === "refused") return { kind: "refused", problem: oneOf(KEY_PROBLEMS, reply.reason) ?? "store_failed" };
  return { kind: refusal(outcome) };
}

export type RemoveResult = { kind: "removed" } | { kind: "refused"; problem: KeyProblem } | { kind: Refusal };

export async function removeKey(provider: KeyProvider): Promise<RemoveResult> {
  const reply = await call({ action: "remove", provider });
  const outcome = outcomeOf(reply);
  if (reply !== null && outcome === "removed") return { kind: "removed" };
  if (reply !== null && outcome === "refused") return { kind: "refused", problem: oneOf(KEY_PROBLEMS, reply.reason) ?? "store_failed" };
  return { kind: refusal(outcome) };
}

/**
 * Which key a Test was about: the last four characters of the key the app gave chela, `short` for a key too short to show
 * any, `none` when the app gave none (chela used its own sign-in or environment). A result is shown only while this still
 * equals the service's current mark (`keyMark`), so a replaced, removed or externally edited key never keeps a result.
 */
export type KeyMark = string;
export const keyMark = (saved: Partial<Record<KeyProvider, string | null>>, provider: Provider): KeyMark => {
  if (!(KEY_PROVIDERS as readonly string[]).includes(provider) || !(provider in saved)) return "none";
  return saved[provider as KeyProvider] ?? "short";
};

export type TestOutcome = { kind: "tested"; result: TestResult; mark: KeyMark } | { kind: Refusal };

/** One real `chela --self-test` against this model. It may use a very small part of the plan or credit. */
export async function testService(model: string): Promise<TestOutcome> {
  const reply = await call({ action: "test", model });
  const outcome = outcomeOf(reply);
  if (reply !== null && outcome === "tested") {
    const mark = reply.app_key !== true ? "none" : typeof reply.last4 === "string" && LAST4.test(reply.last4) ? reply.last4 : "short";
    return { kind: "tested", result: oneOf(TEST_RESULTS, reply.result) ?? "service_error", mark };
  }
  return { kind: refusal(outcome) };
}

export type ModelResult = { kind: "saved"; added: string[]; /** The model is already in the menu through `config.json`; nothing was written. */ configured?: true } | { kind: "refused"; problem: ModelProblem } | { kind: Refusal };

/** Turns one model of the service's list on or off in the model menu. The host answers with every model that is on for the service. */
export async function setModel(provider: ModelProvider, model: string, on: boolean): Promise<ModelResult> {
  const reply = await call({ action: "model", provider, model, on });
  const outcome = outcomeOf(reply);
  // A reply about another service, or without its list, is not an answer to this request.
  if (reply !== null && outcome === "model_saved") {
    if (reply.provider !== provider || !Array.isArray(reply.added)) return { kind: "failed" };
    return { kind: "saved", added: modelIds(reply.added, provider), ...(reply.configured === true ? { configured: true as const } : {}) };
  }
  if (reply !== null && outcome === "model_refused") return { kind: "refused", problem: oneOf(MODEL_PROBLEMS, reply.reason) ?? "not_saved" };
  return { kind: refusal(outcome) };
}

export type ListResult = { kind: "list"; source: "live" | "bundled"; models: string[] } | { kind: Refusal };

/**
 * The ids Add a model can offer for a service. `live`: the service's own current list, which the host fetched without any key;
 * `bundled`: the app's built-in list (the fetch failed, or the service has no list). Ids that do not start with the service's prefix are dropped.
 */
export async function listModels(provider: ModelProvider): Promise<ListResult> {
  const reply = await call({ action: "list", provider });
  const outcome = outcomeOf(reply);
  if (reply !== null && outcome === "model_list") {
    // A malformed list is a failure (the card then shows its built-in list); a valid empty one is not.
    const source = oneOf(["live", "bundled"] as const, reply.source);
    if (reply.provider !== provider || source === null || !Array.isArray(reply.models)) return { kind: "failed" };
    return { kind: "list", source, models: modelIds(reply.models, provider) };
  }
  return { kind: refusal(outcome) };
}
