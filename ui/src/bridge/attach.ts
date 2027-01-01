/** Native file selection. Paths stay on the host, except the draft's selected work folder. */
import { desktopInvoke } from "./desktop";
import { FOLDER_OUTCOMES, type FolderOutcome } from "./manager-client";

export type FileAttachment = {
  name: string;
  nameOnly: boolean;
  /** Opaque host reference for a staged image; never a local path. */
  id?: string;
  size?: number;
  width?: number;
  height?: number;
  preview?: boolean;
  /** Local draft state only; a restored attachment whose host copy is no longer available. */
  gone?: boolean;
};
export type AttachedFile = FileAttachment;
export type PendingTextFile = AttachedFile & { id: string; preview: false };
export type AttachSource = "dialog" | "drop";
export type AttachRequest =
  | { op: AttachSource; folder?: string }
  | { op: "paste"; folder?: string; name?: string; bytes: ArrayBuffer }
  | { op: "confirm" | "discard" | "remove"; id: string }
  | { op: "clear" };
export const MAX_PASTE_BYTES = 5 * 1024 * 1024;
export const MAX_PASTE_BATCH_BYTES = 15 * 1024 * 1024;

/** Plain text takes priority; browser Copy image often adds HTML alongside the file. */
export function clipboardFiles(clipboard: DataTransfer): File[] {
  if (clipboard.getData("text/plain") !== "") return [];
  // Browsers can expose the same files in both lists; use items only as a fallback.
  if (clipboard.files.length > 0) return Array.from(clipboard.files);
  return Array.from(clipboard.items ?? []).flatMap((item) => {
    const file = item.kind === "file" ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

export const REFUSALS = ["too_large", "no_room", "total_bytes", "outside_text_too_large", "unsupported", "convert_heic", "unreadable", "too_many_pictures"] as const;
export type Refusal = typeof REFUSALS[number];
export type RefusalCounts = Partial<Record<Refusal, number>>;

export type AttachResult =
  | { kind: "found"; files: AttachedFile[]; pending: PendingTextFile[]; pictures: number; outside: number; unusable: number; over: number; reasons?: RefusalCounts }
  | { kind: "cancelled" }
  | { kind: "wait" }
  | { kind: "folder"; code: FolderOutcome }
  | { kind: "pending_expired" }
  | { kind: "failed" };

export const isImageAttachment = (file: FileAttachment): file is FileAttachment & { id: string } =>
  file.id !== undefined && file.width !== undefined && file.height !== undefined;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const pictureId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
const pendingId = (id: unknown): id is string => typeof id === "string" && /^pending-[a-f0-9]{16}$/.test(id);
const dimension = (value: unknown) => value === undefined || (count(value) && value > 0 && value <= 0xffffffff);

function file(value: unknown, pending: true): PendingTextFile | null;
function file(value: unknown, pending: false): AttachedFile | null;
function file(value: unknown, pending: boolean): AttachedFile | null {
  const f = value as Partial<AttachedFile> | null;
  if (typeof f?.name !== "string" || f.name === "" || typeof f.nameOnly !== "boolean") return null;
  if (f.id === undefined && !pending && (f.size === undefined || count(f.size)) && f.width === undefined && f.height === undefined && f.preview === undefined) {
    return { name: f.name, nameOnly: f.nameOnly, ...(f.size !== undefined && { size: f.size }) };
  }
  const id = f.id;
  if (!(pending ? pendingId(id) : pictureId(id)) || f.nameOnly || !count(f.size) || f.size === 0 || f.size > MAX_PASTE_BYTES
    || !dimension(f.width) || !dimension(f.height) || typeof f.preview !== "boolean" || (pending && f.preview)) return null;
  if (pending && (f.width !== undefined || f.height !== undefined)) return null;
  return { name: f.name, nameOnly: false, id: id as string, size: f.size, preview: f.preview,
    ...(f.width !== undefined && { width: f.width }), ...(f.height !== undefined && { height: f.height }) };
}

export async function attachFiles(scope: string, request: AttachRequest): Promise<AttachResult> {
  const invoke = desktopInvoke();
  if (!invoke) return { kind: "failed" };
  try {
    const answer = request.op === "paste"
      ? await invoke("attach_files", request.bytes, { headers: {
          "X-Chela-Attachment-Scope": scope,
          ...(request.folder && { "X-Chela-Attachment-Folder": encodeURIComponent(request.folder) }),
          ...(request.name && { "X-Chela-Attachment-Name": encodeURIComponent(request.name) }),
        } })
      : await invoke("attach_files", { scope, request });
    if (answer === null) return { kind: "cancelled" };
    const found = answer as { files?: unknown; pending?: unknown; pictures?: unknown; outside?: unknown; unusable?: unknown; over?: unknown; reasons?: unknown } | undefined;
    if (!found || !Array.isArray(found.files) || !Array.isArray(found.pending) || !count(found.pictures) || !count(found.outside) || !count(found.unusable) || !count(found.over)) return { kind: "failed" };
    const files = found.files.map((value) => file(value, false)).filter((entry) => entry !== null);
    const pending = found.pending.map((value) => file(value, true)).filter((entry) => entry !== null);
    if (files.length !== found.files.length || pending.length !== found.pending.length) return { kind: "failed" };
    const reasons: RefusalCounts = {};
    if (found.reasons !== undefined) {
      if (!found.reasons || typeof found.reasons !== "object" || Array.isArray(found.reasons)) return { kind: "failed" };
      for (const key of REFUSALS) {
        const value = (found.reasons as Record<string, unknown>)[key];
        if (value !== undefined && !count(value)) return { kind: "failed" };
        if (value) reasons[key] = value;
      }
    }
    return { kind: "found", files, pending, pictures: found.pictures, outside: found.outside, unusable: found.unusable, over: found.over,
      ...(Object.keys(reasons).length > 0 && { reasons }) };
  } catch (e) {
    if (e === "attach_pending_expired" && (request.op === "confirm" || request.op === "discard")) {
      return { kind: "pending_expired" };
    }
    const code = FOLDER_OUTCOMES.find((known) => known === e);
    if (code) return { kind: "folder", code };
    return e === "picker_cooling" || e === "picker_busy" ? { kind: "wait" } : { kind: "failed" };
  }
}

/** Authenticate the same-origin image route without putting the launch token in a URL. */
export async function picturePreview(id: string, token: string, signal?: AbortSignal): Promise<string | null> {
  if (!pictureId(id) || !token) return null;
  try {
    const result = await fetch("/prompt-picture/session", {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, mode: "same-origin",
      credentials: "same-origin", redirect: "error", cache: "no-store", signal,
    });
    return result.status === 204 ? `/prompt-picture/${id}` : null;
  } catch {
    return null;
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
