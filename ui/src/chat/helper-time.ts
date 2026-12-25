import type { Helper } from "../bridge/store";

/** Elapsed seconds as m:ss ("0:07", "1:01", "61:05"). */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** The i18n word of each helper status (`workspace.helpers.status.<word>`). */
export const STATUS_KEY = {
  running: "running", ok: "done", error: "failed", timeout: "timed_out", interrupted: "stopped", stopped: "stopped", background: "background", other: "unknown",
} as const satisfies Record<Helper["status"], string>;

/** How long a helper ran (or has run): the UI's own clock while it runs, chela's figure when it sent one, else the clock between start and end. */
export function helperElapsed(h: Helper, now: number): number {
  return h.status === "running" ? (now - h.startedAt) / 1000 : (h.durationSecs ?? ((h.endedAt ?? h.startedAt) - h.startedAt) / 1000);
}
