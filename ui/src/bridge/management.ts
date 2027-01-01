import { THEMES, TEXT_SIZES, type Theme, type TextSize } from "../appearance";
import { PROVIDERS, modelIdOk, type Provider } from "../protocol";

export { modelIdOk };

const TASK_LIMIT = 2;
// Room for two tasks, five 1024-byte recent folders after JSON escaping, eight 128-byte models,
// preferences, six bot profiles and setup diagnostics (bridge MAX_WRITE_BUFFER).
const SNAPSHOT_LIMIT = 32768;
/** bridge/src/models.rs `MAX_MODELS`. */
export const MODEL_LIMIT = 8;
const RECENT_LIMIT = 5;
const FOLDER_LIMIT = 1024;
/** bridge/src/bots.rs `MAX_BOTS`. */
export const BOT_LIMIT = 6;
const BOT_NAME_LIMIT = 40;
const BOT_ID = /^[a-z0-9-]{1,40}$/;
/** The emoji a bot may carry: the same 12 strings, in the same order, as bridge/src/bots.rs `BOT_EMOJI`. */
export const BOT_EMOJI = ["🧾", "📄", "🌐", "🗂️", "✍️", "📣", "📊", "🛒", "🧮", "📅", "💬", "🤖"] as const;
const ID = /^[a-f0-9]{16}$/;
const REVISION = /^[a-f0-9]{16}$/;

declare const revisionBrand: unique symbol;
/**
 * An opaque token of one host value (the preference fields, or the bot list), compared for equality only (#369).
 * A full `preferences` / `bots` command carries the token of the snapshot it was built from; the host refuses it
 * (`stale`) if the value changed since.
 */
export type Revision = string & { readonly [revisionBrand]: true };

declare const taskIdBrand: unique symbol;
export type TaskId = string & { readonly [taskIdBrand]: true };
const allowAllFailures = ["too_old", "limited"] as const;
export type AllowAllFailed = { task: TaskId; reason: (typeof allowAllFailures)[number] };
const phases = ["starting", "ready", "stopped", "closing", "unconfirmed", "failed", "failed_unconfirmed"] as const;
export type TaskPhase = (typeof phases)[number];
export type ManagedTask = {
  task: TaskId;
  request: TaskId | null;
  phase: TaskPhase;
};
/** Why the bridge refused a command before submitting it. Closed set (bridge/src/manager.rs). */
export const REJECTED_REASONS = [
  "invalid", "busy", "folder_missing", "folder_not_a_folder", "folder_not_allowed", "folder_unavailable",
  "folder_busy", "folder_shared", "folder_not_ordinary", "sandbox_unavailable", "confirm_required", "model_not_offered",
] as const;
export type RejectedReason = (typeof REJECTED_REASONS)[number];
/** A model a new task may choose; `provider` is `other` for a service this UI does not know. */
export type OfferedModel = { id: string; provider: Provider; pictures?: boolean };
/** The UI languages a host can remember (bridge/src/preferences.rs `Language`). */
export const PREFERENCE_LANGUAGES = ["en", "th", "ja", "zh-Hans"] as const;
export type PreferenceLanguage = (typeof PREFERENCE_LANGUAGES)[number];
/** The Safety levels a host can remember. Never Full access (bridge/src/preferences.rs `SafetyPreference`). */
export const SAFETY_PREFERENCES = ["read-only", "workspace-write"] as const;
export type SafetyPreference = (typeof SAFETY_PREFERENCES)[number];
/** What a host remembers for new tasks; null = the default. */
export type Preferences = {
  language: PreferenceLanguage | null;
  sandbox: SafetyPreference | null;
  /** One of the snapshot's `models`, or null. */
  model: string | null;
  theme: Theme | null;
  textSize: TextSize | null;
  notifications: boolean | null;
  sidebarCollapsed: boolean | null;
  /** "Ask before running commands" for new tasks; absent until it was first saved (= off). */
  askCommands?: boolean | null;
  /** A saved model was dropped because it is no longer offered. */
  modelReset: boolean;
  /** The host has no saved preferences yet (item 7): set by the desktop, never sent back. */
  firstRun: boolean;
};
export const SETUP_CODES = {
  chela: { works: "ok", no_grok_login: "warn" },
  config: { complete: "ok", dev_env: "warn", changed: "warn", unknown: "warn" },
  signIn: { no_problem_seen: "ok" },
  folder: { ok: "ok", missing: "fail", not_writable: "fail", shared: "fail", refused: "fail", unknown: "warn" },
} as const;
type SetupState = "ok" | "warn" | "fail";
type SetupRow<C> = { code: C; state: SetupState };
type SetupVersion = { major: number; minor: number; patch: number };
export type SetupCheck = {
  [K in keyof typeof SETUP_CODES]: SetupRow<keyof (typeof SETUP_CODES)[K]>;
} & { chela: { version: SetupVersion } };

/** A bot profile (#356): a named assistant with its own work folder. Identity and memory live in the folder. */
export type Bot = { id: string; name: string; emoji: string; folder: string; model: string | null };

export type ContinueFailed = { task: TaskId; reason: "unknown" | "in_use" };

export type ManagementOperation = "create" | "close" | "preferences" | "bots";
export type ManagementEvent =
  | {
    type: "snapshot"; tasks: ManagedTask[]; startupFailures: TaskId[];
    /** Why an Allow all start failed, for the latest ones the host can tell; absent when there are none. */
    allowAllFailed?: AllowAllFailed[];
    /** Continuing starts chela refused for a known reason, the latest ones; absent when there are none. */
    continueFailed?: ContinueFailed[];
    /** The bridge's display form of recently used work folders, most recent first; [] from an older bridge. */
    recentFolders: string[];
    /** Whether a new task may choose its sandbox preset on this host; false from an older bridge. */
    sandboxChoice: boolean;
    /** Whether the host's chela can ask before commands; absent: not said (an older bridge, Linux, or not checked yet). */
    askAvailable?: boolean;
    /** The models a new task may choose, default first; [] from an older bridge or without a choice. */
    models: OfferedModel[];
    /** The id of `models[0]`; null exactly when `models` is empty. */
    defaultModel: string | null;
    /** The host's remembered choices; null when the host cannot save them (CLI, an older desktop app). */
    preferences: Preferences | null;
    /** The token of `preferences`; null exactly when `preferences` is. Equality only. */
    preferencesRevision: Revision | null;
    /** The stored bot profiles; null when the host cannot save them (no bots UI then). */
    bots: Bot[] | null;
    /** The token of `bots`; null exactly when `bots` is. Equality only. */
    botsRevision: Revision | null;
    /** Launch diagnostics, or null when the host did not publish them. */
    setupCheck: SetupCheck | null;
  }
  | { type: "result"; operation: ManagementOperation; id: TaskId; disposition: Disposition }
  | { type: "rejected"; reason: RejectedReason };

const dispositions = ["accepted", "duplicate", "denied", "stale", "unknown"] as const;
/** `stale`: a full write built from an older revision; nothing changed. Only for `preferences` and `bots`. */
type Disposition = typeof dispositions[number];

function toRevision(value: unknown): Revision | null {
  return typeof value === "string" && REVISION.test(value) ? (value as Revision) : null;
}

function toId(value: unknown): TaskId | null {
  return typeof value === "string" && value.length === 16 && ID.test(value)
    ? (value as TaskId)
    : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function row(value: unknown): ManagedTask | null {
  const input = record(value);
  if (!input || Object.keys(input).length !== 3) return null;
  const task = toId(input.task);
  const request = input.request === null ? null : toId(input.request);
  const phase = phases.find((phase) => phase === input.phase);
  if (!task || (input.request !== null && !request) || !phase) return null;
  return { task, request, phase };
}

function allowAllFailedOf(value: unknown): AllowAllFailed[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) return null;
  const list: AllowAllFailed[] = [];
  for (const item of value as unknown[]) {
    const input = record(item);
    if (!input || Object.keys(input).length !== 2) return null;
    const task = toId(input.task);
    const reason = allowAllFailures.find((reason) => reason === input.reason);
    if (!task || !reason || list.some((other) => other.task === task)) return null;
    list.push({ task, reason });
  }
  return list;
}

function continueFailedOf(value: unknown): ContinueFailed[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) return null;
  const list: ContinueFailed[] = [];
  for (const item of value as unknown[]) {
    const input = record(item);
    if (!input || Object.keys(input).length !== 2) return null;
    const task = toId(input.task);
    const reason = input.reason === "unknown" || input.reason === "in_use" ? input.reason : null;
    if (!task || !reason || list.some((other) => other.task === task)) return null;
    list.push({ task, reason });
  }
  return list;
}

function failureIds(value: unknown): TaskId[] | null {
  // Older publishers use a scalar. The two-ID form is ordered oldest first.
  if (!Array.isArray(value)) {
    const id = toId(value);
    return id ? [id] : null;
  }
  if (value.length !== 2) return null;
  const first = toId(value[0]);
  const second = toId(value[1]);
  return first && second && first !== second ? [first, second] : null;
}

// Display text only: bounded, and no control or bidi characters (the bridge rejects those too).
// Control characters, every Unicode format character (Cf: bidi controls, zero-width, BOM, tags), the line and
// paragraph separators (U+2028/2029), every space other than the plain one (Zs: no-break, en/em, ideographic…),
// glyphs that draw as blank (Hangul fillers, the blank Braille pattern) and every default-ignorable code point
// (variation selectors, invisible fillers): each can hide or fake a gap or a break.
const FORMAT = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]|(?! )\p{Zs}/u;
export function spoofable(text: string): boolean {
  return controlOrFormat(text) || FORMAT.test(text);
}

/**
 * The snapshot's own validity rule for folder text: control characters and Unicode format characters (Cf) only, as
 * the bridge rejects. Deliberately looser than `spoofable`: a saved recent folder with a no-break or ideographic space
 * (a Thai or Japanese name) must not reject the whole snapshot on every launch. Such a folder is accepted here and
 * its name is simply not drawn (`spoofable` at the display sites falls back to a fixed label).
 */
const CF = /\p{Cf}/u;
function controlOrFormat(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return CF.test(text);
}

function recentFolders(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > RECENT_LIMIT) return null;
  const folders: string[] = [];
  for (const folder of value as unknown[]) {
    if (typeof folder !== "string" || folder.length === 0 || folder.length > FOLDER_LIMIT || controlOrFormat(folder)) {
      return null;
    }
    folders.push(folder);
  }
  return folders;
}

function offeredModels(value: unknown): OfferedModel[] | null {
  if (!Array.isArray(value) || value.length > MODEL_LIMIT) return null;
  const models: OfferedModel[] = [];
  for (const item of value as unknown[]) {
    const input = record(item);
    if (!input || Object.keys(input).some((key) => key !== "id" && key !== "provider" && key !== "pictures")
      || !modelIdOk(input.id) || typeof input.provider !== "string"
      || models.some((known) => known.id === input.id)) return null;
    const provider = PROVIDERS.find((allowed) => allowed === input.provider && allowed !== "other") ?? "other";
    models.push({ id: input.id, provider, ...(typeof input.pictures === "boolean" && { pictures: input.pictures }) });
  }
  return models;
}

function preferencesOf(value: unknown, models: OfferedModel[]): Preferences | null {
  const input = record(value);
  // `ask_commands` is there only once the switch was saved.
  if (!input || Object.keys(input).length !== (Object.hasOwn(input, "ask_commands") ? 10 : 9)) return null;
  const askCommands = input.ask_commands;
  if (askCommands !== undefined && typeof askCommands !== "boolean") return null;
  const language = input.language === null ? null : PREFERENCE_LANGUAGES.find((allowed) => allowed === input.language);
  const sandbox = input.sandbox === null ? null : SAFETY_PREFERENCES.find((allowed) => allowed === input.sandbox);
  const model = input.model === null ? null : models.find((offered) => offered.id === input.model)?.id;
  const theme = input.theme === null ? null : THEMES.find((allowed) => allowed === input.theme);
  const textSize = input.text_size === null ? null : TEXT_SIZES.find((allowed) => allowed === input.text_size);
  const notifications = input.notifications;
  const sidebarCollapsed = input.sidebar_collapsed;
  if (language === undefined || sandbox === undefined || model === undefined || theme === undefined || textSize === undefined
    || (notifications !== null && typeof notifications !== "boolean")
    || (sidebarCollapsed !== null && typeof sidebarCollapsed !== "boolean")
    || typeof input.model_reset !== "boolean" || typeof input.first_run !== "boolean") {
    return null;
  }
  return { language, sandbox, model, theme, textSize, notifications, sidebarCollapsed, ...(askCommands !== undefined && { askCommands }), modelReset: input.model_reset, firstRun: input.first_run };
}

const BOT_KEYS = ["id", "name", "emoji", "folder", "model"];

/**
 * The bridge's rule for a stored bot (bridge/src/bots.rs `bot_ok`): an id of `[a-z0-9-]{1,40}`, a name of 1..=40
 * characters with no edge space and no control or format character, an emoji from the fixed list, a folder as a
 * recent folder may be and a model id or null. `null` = the host has no bot store.
 */
function botsOf(value: unknown): Bot[] | null | "bad" {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > BOT_LIMIT) return "bad";
  const bots: Bot[] = [];
  for (const item of value as unknown[]) {
    const input = record(item);
    if (!input || Object.keys(input).length !== BOT_KEYS.length || !BOT_KEYS.every((key) => Object.hasOwn(input, key))) {
      return "bad";
    }
    const { id, name, emoji, folder, model } = input;
    if (typeof id !== "string" || !BOT_ID.test(id) || bots.some((known) => known.id === id)
      || typeof name !== "string" || name.length === 0 || [...name].length > BOT_NAME_LIMIT || name !== name.trim()
      || controlOrFormat(name)
      || typeof emoji !== "string" || !BOT_EMOJI.some((allowed) => allowed === emoji)
      || typeof folder !== "string" || folder.length === 0 || folder.length > FOLDER_LIMIT || controlOrFormat(folder)
      || (model !== null && !modelIdOk(model))) {
      return "bad";
    }
    bots.push({ id, name, emoji, folder, model });
  }
  return bots;
}

function setupRow<C extends string>(value: unknown, states: Record<C, SetupState>, keys = 2): SetupRow<C> | null {
  const input = record(value);
  if (!input || Object.keys(input).length !== keys || typeof input.code !== "string" || !Object.hasOwn(states, input.code)) {
    return null;
  }
  const code = input.code as C;
  const state = states[code];
  return input.state === state ? { code, state } : null;
}

function versionPart(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9999;
}

function setupCheckOf(value: unknown): SetupCheck | null {
  const input = record(value);
  if (!input || Object.keys(input).length !== 4) return null;
  const chela = setupRow(input.chela, SETUP_CODES.chela, 3);
  const config = setupRow(input.config, SETUP_CODES.config);
  const signIn = setupRow(input.sign_in, SETUP_CODES.signIn);
  const folder = setupRow(input.folder, SETUP_CODES.folder);
  const version = record(record(input.chela)?.version);
  if (!chela || !config || !signIn || !folder || !version || Object.keys(version).length !== 3) return null;
  const { major, minor, patch } = version;
  if (!versionPart(major) || !versionPart(minor) || !versionPart(patch)) return null;
  return { chela: { ...chela, version: { major, minor, patch } }, config, signIn, folder };
}

export function managementEvent(raw: string): ManagementEvent | null {
  if (raw.length > SNAPSHOT_LIMIT) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const input = record(data);
  if (!input) return null;
  if (input.type === "result" && Object.keys(input).length === 4) {
    const operation = input.operation;
    const id = toId(input.id);
    const disposition = dispositions.find((value) => value === input.disposition);
    if ((operation === "create" || operation === "close" || operation === "preferences" || operation === "bots") && id && disposition) {
      // A create or a close has no revision to be stale against.
      if (disposition === "stale" && operation !== "preferences" && operation !== "bots") return null;
      return { type: "result", operation, id, disposition };
    }
    return null;
  }
  const keys = Object.keys(input).length;
  const reason = REJECTED_REASONS.find((allowed) => allowed === input.reason);
  if (input.type === "rejected" && keys === 2 && reason) {
    return { type: "rejected", reason };
  }
  if (input.type !== "snapshot" || !Array.isArray(input.tasks) || input.tasks.length > TASK_LIMIT) {
    return null;
  }
  const startupFailures = Object.hasOwn(input, "failed") ? failureIds(input.failed) : [];
  const hasRecent = Object.hasOwn(input, "recent_folders");
  const hasChoice = Object.hasOwn(input, "sandbox_choice");
  const recent = hasRecent ? recentFolders(input.recent_folders) : [];
  if (!startupFailures || !recent || (hasChoice && typeof input.sandbox_choice !== "boolean")) return null;
  // `models` and `default_model` come together (a bridge with model choice) or not at all.
  const hasModels = Object.hasOwn(input, "models");
  if (hasModels !== Object.hasOwn(input, "default_model")) return null;
  const models = hasModels ? offeredModels(input.models) : [];
  const defaultModel = hasModels ? input.default_model : null;
  if (!models || defaultModel !== (models[0]?.id ?? null)) return null;
  // `preferences` only from a host that can save them; a model in it must be offered.
  const hasPreferences = Object.hasOwn(input, "preferences");
  const preferences = hasPreferences ? preferencesOf(input.preferences, models) : null;
  if (hasPreferences && !preferences) return null;
  // The token comes with its value or not at all (the host cannot be written to without one).
  const hasPreferencesRevision = Object.hasOwn(input, "preferences_revision");
  const preferencesRevision = hasPreferencesRevision ? toRevision(input.preferences_revision) : null;
  if (hasPreferences !== hasPreferencesRevision || (hasPreferencesRevision && !preferencesRevision)) return null;
  // `bots` only from a host that can save them; absent reads as no bots UI.
  const hasBots = Object.hasOwn(input, "bots");
  const bots = hasBots ? botsOf(input.bots) : null;
  if (bots === "bad") return null;
  const hasBotsRevision = Object.hasOwn(input, "bots_revision");
  const botsRevision = hasBotsRevision ? toRevision(input.bots_revision) : null;
  // `bots: null` reads as no store (older publishers), so it carries no token either.
  if ((bots !== null) !== hasBotsRevision || (hasBotsRevision && !botsRevision)) return null;
  const hasSetupCheck = Object.hasOwn(input, "setup_check");
  const setupCheck = hasSetupCheck ? setupCheckOf(input.setup_check) : null;
  if (hasSetupCheck && !setupCheck) return null;
  // `ask_available` only from a host that has checked whether its chela can ask before commands.
  const hasAsk = Object.hasOwn(input, "ask_available");
  if (hasAsk && typeof input.ask_available !== "boolean") return null;
  const hasAllowAllFailed = Object.hasOwn(input, "allow_all_failed");
  const allowAllFailed = hasAllowAllFailed ? allowAllFailedOf(input.allow_all_failed) : null;
  if (hasAllowAllFailed && !allowAllFailed) return null;
  const hasContinueFailed = Object.hasOwn(input, "continue_failed");
  const continueFailed = hasContinueFailed ? continueFailedOf(input.continue_failed) : null;
  if (hasContinueFailed && !continueFailed) return null;
  const expected = Number(hasContinueFailed) + Number(hasAllowAllFailed) + Number(hasAsk) + 2 + Number(startupFailures.length > 0) + Number(hasRecent) + Number(hasChoice) + 2 * Number(hasModels)
    + 2 * Number(hasPreferences) + Number(hasBots) + Number(hasBotsRevision) + Number(hasSetupCheck);
  if (keys !== expected) return null;
  const tasks: ManagedTask[] = [];
  for (const value of input.tasks as unknown[]) {
    const task = row(value);
    if (!task || tasks.some((existing) => existing.task === task.task || existing.request === task.request)) {
      return null;
    }
    tasks.push(task);
  }
  return {
    type: "snapshot", tasks, startupFailures, recentFolders: recent, sandboxChoice: input.sandbox_choice === true,
    models, defaultModel: models[0]?.id ?? null, preferences, preferencesRevision, bots, botsRevision, setupCheck,
    ...(hasAsk && { askAvailable: input.ask_available === true }),
    ...(allowAllFailed && { allowAllFailed }),
    ...(continueFailed && { continueFailed }),
  };
}

type LocalAddress = Pick<Location, "protocol" | "hostname" | "port">;

function desktopOrigin(address: LocalAddress): string | null {
  const { protocol, hostname, port } = address;
  if (
    protocol !== "http:" ||
    (hostname !== "127.0.0.1" && hostname !== "localhost") ||
    !/^[1-9][0-9]{0,4}$/.test(port) ||
    Number(port) > 65535
  ) return null;
  return `ws://${hostname}:${port}`;
}

export function managementSocket(address: LocalAddress = window.location): string | null {
  const origin = desktopOrigin(address);
  return origin && `${origin}/manage`;
}

export function taskSocket(value: unknown, address: LocalAddress = window.location): string | null {
  const origin = desktopOrigin(address);
  const task = toId(value);
  return origin && task ? `${origin}/task/${task}/ws` : null;
}
