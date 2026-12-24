import { FOLDER_OUTCOMES, type FolderOutcome, type Outcome } from "../bridge/manager-client";

const FOCUSABLE = 'input:not(:disabled), button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])';

/** What Tab can really reach: browsers visit one radio per group (the checked one, else the first). */
export function tabStops(root: HTMLElement): HTMLElement[] {
  const stops = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
  const radios = (name: string) =>
    stops.filter((o): o is HTMLInputElement => o instanceof HTMLInputElement && o.type === "radio" && o.name === name);
  return stops.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || el.name === "") return true;
    const group = radios(el.name);
    return el === (group.find((o) => o.checked) ?? group[0]);
  });
}

/**
 * The last path segment ("~/Documents/shop" gives "shop"); the whole text when there is none. Platform-aware: on macOS and Linux only `/`
 * separates (a backslash is an ordinary letter in a folder name); a Windows path (a drive or `\\` start) splits on both.
 */
export function basename(path: string): string {
  const windows = /^([A-Za-z]:[\\/]|\\\\)/.test(path);
  const parts = path.split(windows ? /[\\/]/ : "/").filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}
export const MODEL_ERROR = "ai.error.model_not_offered";
const FOLDER_ERROR: Record<FolderOutcome, string> = {
  folder_missing: "folder.error.missing",
  folder_not_a_folder: "folder.error.not_a_folder",
  folder_not_allowed: "folder.error.not_allowed",
  folder_unavailable: "folder.error.unavailable",
  folder_busy: "folder.error.busy",
  folder_shared: "folder.error.shared",
  folder_not_ordinary: "folder.error.continue_refused",
};

/** The i18n key of an error for a finished create, or null when it went through (or is not an error). */
export function createErrorKey(outcome: Outcome | null): string | null {
  if (outcome === null || outcome === "accepted" || outcome === "duplicate") return null;
  if (outcome === "unknown") return "folder.error.unconfirmed";
  if (outcome === "model_not_offered") return MODEL_ERROR;
  return (FOLDER_OUTCOMES as readonly string[]).includes(outcome)
    ? FOLDER_ERROR[outcome as FolderOutcome]
    : `tabs.manager.${outcome}`;
}

/** A long path with its middle cut out ("~/Documents/…/shop"), for rows that have no room; the full path belongs in `title`. */
export function midTrunc(path: string, max = 38): string {
  if (path.length <= max) return path;
  const keep = max - 1;
  const head = Math.ceil(keep / 3);
  return `${path.slice(0, head)}…${path.slice(path.length - (keep - head))}`;
}
