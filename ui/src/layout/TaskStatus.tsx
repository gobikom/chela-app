import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useTaskAttentionDetail, type Attention, type Unseen } from "../bridge/attention";
import { spoofable, type TaskId, type TaskPhase } from "../bridge/management";
import type { Client } from "../bridge/client";
import { useOwner, useOwnerStore } from "../bridge/owner";
import type { ChangedFiles, PreviewState } from "../bridge/store";
import { Icon } from "../ui/icons";
import { basename } from "./folder";
import { unsafeName } from "./drawable";

/** What a task tab says about its task. Always an icon plus words, never colour alone (v6 P0-13). */
export type TabState = "need" | "run" | "done" | "stopped" | "denied" | "blocked" | "ready" | "starting" | "closing";

/** What each task reports up to the deck and the shell: attention, tab state, changed-file count, folder name. */
export type TaskReport = {
  attention: Attention | null; /** A reply not seen yet, even while an approval outranks it in `attention`. */ unseen: Unseen | null; state: TabState; changes: number; folder: string | null;
  /** The task's latest changed-files frame itself (null until it arrives), and whether the task is Read only: Changes draws from these. */
  data: ChangedFiles | null; readOnly: boolean;
  /** The task's file preview and the way to ask for one (#214). */
  preview: PreviewState | null; openPreview: (path: string) => void;
  /** The task's own info has arrived: `folder` is then final (null = none or suppressed), and a provisional folder no longer counts. */
  known: boolean;
  /** The first 140 characters of the task's last settled reply and when it settled (this session only; chela's words, text nodes only). */
  lastReply: string | null; replyAt: number | null;
};

// Glyphs and tints follow v6 `stMeta` / `.tsi`. `ready` (no turn yet) is neutral and not in v6: nothing is "Done" before it starts.
const META: Record<TabState, { glyph: string; tint: string }> = {
  need: { glyph: "!", tint: "bg-warn/[.12] text-warn" },
  run: { glyph: "", tint: "bg-accent/[.12] text-accent-t" },
  starting: { glyph: "", tint: "bg-accent/[.12] text-accent-t" },
  done: { glyph: "✓", tint: "bg-ok/[.12] text-ok" },
  stopped: { glyph: "■", tint: "bg-ctl-h text-text2" },
  denied: { glyph: "✕", tint: "bg-bad/[.14] text-bad" },
  closing: { glyph: "", tint: "bg-ctl-h text-text2" },
  blocked: { glyph: "", tint: "bg-bad/[.14] text-bad" },
  ready: { glyph: "•", tint: "bg-ctl-h text-text2" },
};

/** Tab state from the task's own store and its process phase. Approval outranks everything but a dead agent. */
export function tabState(input: {
  phase: TaskPhase | null; stopped: boolean; attention: Attention | null; running: boolean;
  lastEnd: "clean" | "interrupted" | "failed" | null;
  /** The last turn ended on the user's own Stop (store `stoppedByYou`). */
  stoppedByYou?: boolean;
  /** The user said Deny to an ask in the last turn (store `denied`, sticky for the turn). */
  denied?: boolean;
}): TabState {
  const { phase, stopped, attention, running, lastEnd, stoppedByYou = false, denied = false } = input;
  if (phase === "closing") return "closing";
  if (phase === "starting") return "starting";
  if (phase !== null && phase !== "ready") return "blocked";
  if (stopped) return "blocked";
  if (attention === "approval") return "need";
  if (running) return "run";
  // "interrupted" is any unclean end; only one the store recorded as the user's own Stop reads "Stopped by you" (■).
  if (lastEnd === "interrupted" && stoppedByYou) return "stopped";
  if (attention === "problem" || lastEnd === "failed" || lastEnd === "interrupted") return "blocked";
  // After a Deny the turn may still end cleanly, but what was asked was not done: never a ✓ (AC3.5).
  if (lastEnd === "clean") return denied ? "denied" : "done";
  return "ready";
}

/**
 * Asks the bridge for a listed file's preview over this task's socket. The store shows it as loading, or as refused
 * with a fixed reason when the socket cannot take the command. It works after chela has ended, until the task closes
 * (#268). The path is never logged.
 */
export function usePreviewOpener(client: Pick<Client, "send"> | null) {
  const owner = useOwnerStore();
  return useCallback((path: string) => {
    const state = owner.getState();
    // One request at a time: a pick made while one is in flight waits, and is sent by the client when it settles.
    const id = state.previewAsk(path);
    if (id !== null && client?.send({ type: "preview", id, path }) !== true) state.previewFailed(path, "unavailable");
  }, [owner, client]);
}

/** One task's report for the mounted owner. `phase` is null on the single-task page (no process phase there). */
export function useTaskReport(visible: boolean, interactive: boolean, phase: TaskPhase | null, client: Pick<Client, "send"> | null = null): TaskReport {
  const { attention, unseen } = useTaskAttentionDetail(visible, interactive);
  const running = useOwner((s) => s.running);
  const lastEnd = useOwner((s) => s.lastEnd);
  const stopped = useOwner((s) => s.stopped !== null);
  const stoppedByYou = useOwner((s) => s.stoppedByYou);
  const denied = useOwner((s) => s.denied);
  const folder = useOwner((s) => s.taskInfo?.folder ?? null);
  const known = useOwner((s) => s.taskInfo !== null);
  const data = useOwner((s) => s.changes);
  const readOnly = useOwner((s) => s.taskInfo?.sandbox === "read-only");
  const preview = useOwner((s) => s.preview);
  const openPreview = usePreviewOpener(client);
  // The reply of the finished turn, not the one still streaming: the selector yields undefined while the agent is running.
  const settled = useOwner((s) => (s.running ? undefined : lastReplyOf(s.messages)?.text));
  const settledId = useOwner((s) => (s.running ? undefined : lastReplyOf(s.messages)?.id));
  const [reply, setReply] = useState<{ id: string | null; text: string | null; at: number | null }>({ id: null, text: null, at: null });
  // A new settled reply is a new message id, so two replies with the same words still get their own time.
  useEffect(() => {
    if (settled && settledId) setReply((was) => (was.id === settledId && was.text === settled ? was : { id: settledId, text: settled, at: was.id === settledId ? was.at : Date.now() }));
  }, [settled, settledId]);
  const changes = data ? data.files.length + data.more : 0;
  return {
    attention,
    unseen,
    state: tabState({ phase, stopped, attention, running, lastEnd, stoppedByYou, denied }),
    changes,
    data,
    readOnly,
    preview,
    openPreview,
    // A spoofable folder is never drawn: the tab falls back to the plain "Task N".
    folder: folder === null || spoofable(folder) ? null : basename(folder),
    known,
    lastReply: reply.text,
    replyAt: reply.at,
  };
}

/** The last assistant message's first 140 characters (null when there is none or it is empty). */
function lastReplyOf(messages: readonly { id: string; role: string; text: string }[]): { id: string; text: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    const text = message.text.trim();
    return text === "" ? null : { id: message.id, text: [...text].slice(0, 140).join("") };
  }
  return null;
}

/** Reports a task up to its owner (the deck). Renders nothing; must sit inside the task's owner. */
export function TaskReporter({ id, visible, interactive, phase, client, onReport }: {
  id: TaskId; visible: boolean; interactive: boolean; phase: TaskPhase; client: Pick<Client, "send"> | null;
  onReport: (id: TaskId, report: TaskReport | null) => void;
}) {
  const report = useTaskReport(visible, interactive, phase, client);
  const { attention, unseen, state, changes, folder, known, data, readOnly, preview, openPreview, lastReply, replyAt } = report;
  useEffect(() => { onReport(id, { attention, unseen, state, changes, folder, known, data, readOnly, preview, openPreview, lastReply, replyAt }); }, [id, attention, unseen, state, changes, folder, known, data, readOnly, preview, openPreview, lastReply, replyAt, onReport]);
  useEffect(() => () => onReport(id, null), [id, onReport]);
  return null;
}

/** The tab's status icon (v6 `.tsi`, 18px); its words travel in the tab's accessible name and title. */
export function StatusIcon({ state }: { state: TabState }) {
  const { glyph, tint } = META[state];
  return (
    <span aria-hidden="true" data-state={state}
      className={`inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-sm text-11 font-extrabold ${tint}`}>
      {state === "run" || state === "starting" || state === "closing"
        ? <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
        : state === "blocked" ? <Icon name="alert" size={12} /> : glyph}
    </span>
  );
}

/** The state's words ("Needs your OK", "Working", …). */
export function useStateLabel() {
  const { t } = useTranslation();
  return (state: TabState) => t(`tabs.state.${state}`);
}

/** The name or folder actually shown after the task number. */
export function taskTitleDetail(folder: string | null, name?: string | null, isolateName = false): string | null {
  // Plain-text titles (including native options and tooltips) cannot contain a <bdi>.
  return name && !unsafeName(name) ? (isolateName ? `\u2068${name}\u2069` : name) : folder;
}

/**
 * The one name of a task, everywhere it is written as plain text (tab, palette, menus, Changes, Home): "Task 2 · 🧾 Bot · Shop"
 * is number, then the bot when the task came from one, then the name the person gave it or else its folder. A part that is
 * unknown or not safe to draw is left out ("Task 2" when none is left). Strings only; nothing here is ever logged.
 */
export function useTabTitle() {
  const { t } = useTranslation();
  return (number: number, folder: string | null, name: string | null = null, isolateName = false, bot: string | null = null) => {
    const display = taskTitleDetail(folder, name, isolateName);
    if (display && bot) return t("tabs.titled_bot", { number, bot, folder: display });
    if (display || bot) return t("tabs.titled", { number, folder: display ?? bot });
    return t("tabs.named", { number });
  };
}
