import i18n from "../i18n";
import { desktopInvoke, notifyLang } from "./desktop";

/**
 * The Connectors page's desktop commands (`connectors` and `connectors_exec` in desktop/src-tauri/src/connectors.rs). Adding a
 * Program connector goes to `connectors_exec`, which has its own permission and asks the person in a NATIVE dialog (full
 * path, every option) before chela runs; everything else goes to `connectors`. The app only ADDS programs: check, enable and
 * disable are web-address only, and the desktop refuses them for a program.
 *
 * Program connectors: the program and its options are a user-typed contract. The options are passed to chela once and are never
 * stored, echoed, logged or listed back; a secret belongs in an env file (`--env-file`), never in an option. The page sends a closed
 * request and reads a closed reply; anything else is `failed`. Rule #21: a connector name, address or file name is user text,
 * so it is only ever passed to the desktop and shown in the UI (`<bdi dir="ltr">`), never logged. The page never names a
 * file path: the native dialog picks it, the desktop keeps it, and the page holds an id and a display name.
 */

/** chela's name rule: 1 to 64 ASCII letters, digits, `_` or `-`. */
export const CONNECTOR_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const TIMEOUT_MAX = 86400;

export type ConnectorRow = {
  /** `null`: chela could not name this entry (shown without actions). */
  name: string | null;
  transport: "web" | "program";
  /** The address's scheme and host (web) or the program's file name; never more. */
  target: string | null;
  enabled: boolean;
  token: boolean;
  /** How many extra settings are stored. Only a count: the keys are user text. */
  envCount: number;
  timeoutSecs: number | null;
};

export type TestStatus = "ok" | "timeout" | "spawn_failed" | "io_error" | "protocol_error" | "not_found" | "invalid_config";
const STATUSES: readonly string[] = ["ok", "timeout", "spawn_failed", "io_error", "protocol_error", "not_found", "invalid_config"];

/** Why a request did not run or did not work. `busy`: another one is running. `unavailable`: no chela to run yet. */
export type Refusal = "busy" | "unavailable" | "failed";

export type FilePurpose = "token" | "env";
export type PickedFile = { id: number; name: string };
export type PickResult = { kind: "picked"; file: PickedFile } | { kind: "cancelled" } | { kind: "wait" } | { kind: "failed" };

export type AddInput = {
  /** The Add session the picked file ids belong to (from `beginConnectorSession`). */
  session: number;
  name: string;
  transport: "web" | "program";
  url?: string;
  command?: string;
  args?: string[];
  tokenFile?: number;
  envFile?: number;
  autoload?: boolean;
  timeoutSecs?: number;
  replace?: boolean;
};
/**
 * `too_long`: the program or its options are too long to show whole in the native dialog. `rejected`: chela did not accept the details or a file. `file_problem`: it could not read a file. `unconfirmed`: chela's settings
 * write may or may not have happened. `denied`: the person did not allow the program in the native dialog.
 */
export type AddOutcome = "added" | "exists" | "invalid" | "rejected" | "file_problem" | "unconfirmed" | "denied" | "too_long" | Refusal;

/** True inside the desktop shell, the only place chela can be run. */
export function canManageConnectors(): boolean {
  return desktopInvoke() !== undefined;
}

/** The one request that registers a program: it goes to the permission that asks natively first. The app never starts a program. */
function needsExec(request: { action: string; transport?: string }): boolean {
  return request.action === "add" && request.transport === "program";
}

async function call(request: { action: string; transport?: string; [key: string]: unknown }): Promise<Record<string, unknown> | null> {
  const invoke = desktopInvoke();
  if (!invoke) return null;
  try {
    const reply = needsExec(request)
      ? await invoke("connectors_exec", { request, lang: notifyLang(i18n.language) })
      : await invoke("connectors", { request });
    return typeof reply === "object" && reply !== null && typeof (reply as { outcome?: unknown }).outcome === "string" ? (reply as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const outcomeOf = (reply: Record<string, unknown> | null): string => (reply === null ? "failed" : String(reply.outcome));
const refusal = (outcome: string): Refusal => (outcome === "busy" || outcome === "unavailable" ? outcome : "failed");

function row(value: unknown): ConnectorRow | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  const name = r.name === null || typeof r.name === "string" ? r.name : undefined;
  if (name === undefined || (name !== null && !CONNECTOR_NAME.test(name))) return null;
  if (r.transport !== "web" && r.transport !== "program") return null;
  if (typeof r.enabled !== "boolean" || typeof r.token !== "boolean") return null;
  const target = typeof r.target === "string" ? r.target : null;
  const envCount = typeof r.env_count === "number" && Number.isSafeInteger(r.env_count) && r.env_count >= 0 ? r.env_count : 0;
  const timeoutSecs = typeof r.timeout_secs === "number" && Number.isSafeInteger(r.timeout_secs) && r.timeout_secs >= 1 && r.timeout_secs <= TIMEOUT_MAX ? r.timeout_secs : null;
  return { name, transport: r.transport, target, enabled: r.enabled, token: r.token, envCount, timeoutSecs };
}

/** chela's connectors, from `chela mcp list --json`. */
export async function listConnectors(): Promise<{ kind: "ok"; rows: ConnectorRow[] } | { kind: Refusal }> {
  const reply = await call({ action: "list" });
  const outcome = outcomeOf(reply);
  if (outcome !== "listed") return { kind: refusal(outcome) };
  const list = reply?.connectors;
  if (!Array.isArray(list)) return { kind: "failed" };
  const rows = list.map(row);
  return rows.every((r): r is ConnectorRow => r !== null) ? { kind: "ok", rows } : { kind: "failed" };
}

// The desktop's per-picker wait codes (`picker_cooling`, `picker_busy`): not now, not broken.
const WAIT_CODES = ["picker_cooling", "picker_busy"];

/** Starts one Add session: every picked file belongs to it, and a new session forgets the earlier picks. `null`: not available. */
export async function beginConnectorSession(): Promise<number | null> {
  const reply = await call({ action: "begin" });
  const id = reply?.id;
  return reply?.outcome === "session" && typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Opens the native file dialog. Only the desktop sees the path; the page gets an id and a name to show. */
export async function pickConnectorFile(purpose: FilePurpose, session: number): Promise<PickResult> {
  const invoke = desktopInvoke();
  if (!invoke) return { kind: "failed" };
  try {
    const reply = (await invoke("connectors", { request: { action: "pick_file", purpose, session } })) as { outcome?: unknown; id?: unknown; name?: unknown } | null;
    if (reply?.outcome === "cancelled") return { kind: "cancelled" };
    if (reply?.outcome === "picked" && typeof reply.id === "number" && Number.isSafeInteger(reply.id) && reply.id > 0 && typeof reply.name === "string") {
      return { kind: "picked", file: { id: reply.id, name: reply.name } };
    }
    return { kind: "failed" };
  } catch (error) {
    return { kind: typeof error === "string" && WAIT_CODES.includes(error) ? "wait" : "failed" };
  }
}

/** The desktop drops one picked file (Clear, or a replaced pick). Best effort. */
export async function releaseConnectorFile(id: number): Promise<void> {
  await call({ action: "release", id });
}

/** The desktop forgets this session's picked paths (leaving the Add page). A stale session is ignored there. Best effort. */
export async function forgetConnectorFiles(session: number): Promise<void> {
  await call({ action: "forget", session });
}

const ADD_OUTCOMES: readonly string[] = ["added", "exists", "invalid", "rejected", "file_problem", "unconfirmed", "denied", "too_long"];

export async function addConnector(input: AddInput): Promise<AddOutcome> {
  const reply = await call({
    action: "add", session: input.session, name: input.name, transport: input.transport, url: input.url ?? null, command: input.command ?? null,
    args: input.args ?? [], token_file: input.tokenFile ?? null, env_file: input.envFile ?? null,
    autoload: input.autoload ?? null, timeout_secs: input.timeoutSecs ?? null, replace: input.replace ?? false,
  });
  const outcome = outcomeOf(reply);
  return ADD_OUTCOMES.includes(outcome) ? (outcome as AddOutcome) : refusal(outcome);
}

/** `not_found`: chela no longer has this connector. */
/** `unconfirmed`: the change may or may not have been saved. */
export type EditOutcome = "done" | "not_found" | "unconfirmed" | Refusal;

async function edit(action: "enable" | "disable" | "remove", name: string): Promise<EditOutcome> {
  const outcome = outcomeOf(await call({ action, name }));
  return outcome === "done" || outcome === "not_found" || outcome === "unconfirmed" ? outcome : refusal(outcome);
}

export const setConnectorEnabled = (name: string, enabled: boolean) => edit(enabled ? "enable" : "disable", name);
export const removeConnector = (name: string) => edit("remove", name);

export type TestResult = { kind: "tested"; status: TestStatus; toolCount: number | null } | { kind: Refusal };

export async function testConnector(name: string): Promise<TestResult> {
  const reply = await call({ action: "test", name });
  const outcome = outcomeOf(reply);
  if (outcome !== "tested") return { kind: refusal(outcome) };
  const status = reply?.status;
  if (typeof status !== "string" || !STATUSES.includes(status)) return { kind: "failed" };
  const count = reply?.tool_count;
  return { kind: "tested", status: status as TestStatus, toolCount: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null };
}
