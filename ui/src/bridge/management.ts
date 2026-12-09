import { PROVIDERS, type Provider } from "../protocol";

const TASK_LIMIT = 2;
// Room for two tasks, five 1024-byte recent folders after JSON escaping and eight 128-byte models
// (bridge MAX_WRITE_BUFFER).
const SNAPSHOT_LIMIT = 16384;
/** bridge/src/models.rs `MAX_MODELS` and `MAX_MODEL_BYTES`. */
const MODEL_LIMIT = 8;
const MODEL_BYTES = 128;
const MODEL_ID = /^[A-Za-z0-9._:@+][A-Za-z0-9._:/@+-]*$/;
const RECENT_LIMIT = 5;
const FOLDER_LIMIT = 1024;
const ID = /^[a-f0-9]{16}$/;

declare const taskIdBrand: unique symbol;
export type TaskId = string & { readonly [taskIdBrand]: true };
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
  "folder_busy", "sandbox_unavailable", "confirm_required", "model_not_offered",
] as const;
export type RejectedReason = (typeof REJECTED_REASONS)[number];
/** A model a new task may choose; `provider` is `other` for a service this UI does not know. */
export type OfferedModel = { id: string; provider: Provider };
export type ManagementEvent =
  | {
    type: "snapshot"; tasks: ManagedTask[]; startupFailures: TaskId[];
    /** The bridge's display form of recently used work folders, most recent first; [] from an older bridge. */
    recentFolders: string[];
    /** Whether a new task may choose its sandbox preset on this host; false from an older bridge. */
    sandboxChoice: boolean;
    /** The models a new task may choose, default first; [] from an older bridge or without a choice. */
    models: OfferedModel[];
    /** The id of `models[0]`; null exactly when `models` is empty. */
    defaultModel: string | null;
  }
  | { type: "result"; operation: "create" | "close"; id: TaskId; disposition: Disposition }
  | { type: "rejected"; reason: RejectedReason };

const dispositions = ["accepted", "duplicate", "denied", "unknown"] as const;
type Disposition = typeof dispositions[number];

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
// Control characters and every Unicode format character (Cf: bidi controls, zero-width, BOM, tags).
const FORMAT = /\p{Cf}/u;
export function spoofable(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return FORMAT.test(text);
}

function recentFolders(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > RECENT_LIMIT) return null;
  const folders: string[] = [];
  for (const folder of value as unknown[]) {
    if (typeof folder !== "string" || folder.length === 0 || folder.length > FOLDER_LIMIT || spoofable(folder)) {
      return null;
    }
    folders.push(folder);
  }
  return folders;
}

/** The bridge's model id rule (bridge/src/models.rs `check`). */
export function modelIdOk(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MODEL_BYTES && MODEL_ID.test(id)
    && !id.includes("//") && !id.split("/").includes("..");
}

function offeredModels(value: unknown): OfferedModel[] | null {
  if (!Array.isArray(value) || value.length > MODEL_LIMIT) return null;
  const models: OfferedModel[] = [];
  for (const item of value as unknown[]) {
    const input = record(item);
    if (!input || Object.keys(input).length !== 2 || !modelIdOk(input.id) || typeof input.provider !== "string"
      || models.some((known) => known.id === input.id)) return null;
    const provider = PROVIDERS.find((allowed) => allowed === input.provider && allowed !== "other") ?? "other";
    models.push({ id: input.id, provider });
  }
  return models;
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
    if ((operation === "create" || operation === "close") && id && disposition) {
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
  const expected = 2 + Number(startupFailures.length > 0) + Number(hasRecent) + Number(hasChoice) + 2 * Number(hasModels);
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
    models, defaultModel: models[0]?.id ?? null,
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
