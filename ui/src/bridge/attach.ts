/**
 * "Add files": the desktop's `attach_files` command and its drag events. The page never names a file: the desktop opens the
 * dialog (or holds the dropped paths), checks each file against the task folder and answers with names relative to it.
 * Plain web has no IPC, so there is no button there. Nothing here is logged (rule #21).
 */
import { desktopInvoke } from "./desktop";
import { FOLDER_OUTCOMES, type FolderOutcome } from "./manager-client";

export type AttachedFile = { name: string; nameOnly: boolean };
export type AttachSource = "dialog" | "drop";
export type AttachResult =
  | { kind: "found"; files: AttachedFile[]; pictures: number; outside: number; unusable: number; over: number }
  | { kind: "cancelled" }
  /** Another system dialog is open, or this one closed a moment ago. */
  | { kind: "wait" }
  /** The task folder cannot be used; trying again as it is does not help (except `folder_busy`). */
  | { kind: "folder"; code: FolderOutcome }
  | { kind: "failed" };

/** The desktop's fixed refusals that mean "not now", not "broken" (as for the folder picker). */
const WAIT_CODES = ["picker_cooling", "picker_busy"];

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const file = (value: unknown): value is AttachedFile => {
  const f = value as Partial<AttachedFile> | null;
  return typeof f?.name === "string" && f.name !== "" && typeof f.nameOnly === "boolean";
};

export async function attachFiles(folder: string, source: AttachSource): Promise<AttachResult> {
  const invoke = desktopInvoke();
  if (!invoke) return { kind: "failed" };
  try {
    const answer = await invoke("attach_files", { folder, source });
    if (answer === null) return { kind: "cancelled" };
    const found = answer as { files?: unknown; pictures?: unknown; outside?: unknown; unusable?: unknown; over?: unknown } | undefined;
    if (!found || !Array.isArray(found.files) || !found.files.every(file) || !count(found.pictures) || !count(found.outside) || !count(found.unusable) || !count(found.over)) {
      return { kind: "failed" };
    }
    return { kind: "found", files: found.files.map((f) => ({ name: f.name, nameOnly: f.nameOnly })), pictures: found.pictures, outside: found.outside, unusable: found.unusable, over: found.over };
  } catch (e) {
    const code = FOLDER_OUTCOMES.find((known) => known === e);
    if (code) return { kind: "folder", code };
    return typeof e === "string" && WAIT_CODES.includes(e) ? { kind: "wait" } : { kind: "failed" };
  }
}

/** The event the desktop raises in the chat window for a drag of files over it (`attach::EVENT`). */
export const FILE_DRAG = "chela-files";
export type FileDrag = "enter" | "leave" | "drop";

export function onFileDrag(listener: (what: FileDrag) => void): () => void {
  const handle = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (detail === "enter" || detail === "leave" || detail === "drop") listener(detail);
  };
  window.addEventListener(FILE_DRAG, handle);
  return () => window.removeEventListener(FILE_DRAG, handle);
}
