import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore as useZustand } from "zustand";
import type { Client } from "../bridge/client";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { activeCompact, activeGoal, type State } from "../bridge/store";
import { approvalWaiting } from "../bridge/attention";
import { queueOf, type QueueState } from "../bridge/queue";
import { goalBytes, goalText, MAX_GOAL_BYTES, MAX_GOAL_CHARS } from "../bridge/prompt-limit";
import type { GoalResultCode } from "../protocol";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { FieldArea } from "../ui/Field";
import { Icon } from "../ui/icons";
import { IconButton } from "../ui/IconButton";
import { newRequest } from "../bridge/manager-client";

/** Opens the goal dialog with the control that opened it (focus comes back there when it closes). */
export type OpenGoal = (opener: HTMLElement | null) => void;

const GoalEditorContext = createContext<OpenGoal | null>(null);
export const useGoalEditor = () => useContext(GoalEditorContext);

/** Provides the goal dialog for a task. Mounted by the task panel (the menu) and by Chat (the line). */
export function GoalProvider({ client, children, fallbackId }: { client: Pick<Client, "send">; children: ReactNode; fallbackId?: string }) {
  const [opener, setOpener] = useState<{ element: HTMLElement | null } | null>(null);
  const previous = useRef<{ element: HTMLElement | null } | null>(null);
  const open = useCallback<OpenGoal>((element) => setOpener({ element }), []);
  const close = useCallback(() => setOpener(null), []);
  // When the dialog closes and its opener is gone with the goal line, focus goes to the message box.
  // Not a layout effect: the page is `inert` until the dialog's own cleanup has run, and takes no focus.
  useEffect(() => {
    const before = previous.current;
    previous.current = opener;
    if (opener !== null || before === null) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected) return;
    if (before.element?.isConnected) return;
    if (fallbackId !== undefined) document.getElementById(fallbackId)?.focus();
  }, [opener, fallbackId]);
  return (
    <GoalEditorContext.Provider value={open}>
      {children}
      {opener !== null && (
        <GoalDialog client={client} opener={opener.element} onClose={close} />
      )}
    </GoalEditorContext.Provider>
  );
}

/** Whether a goal change cannot be made now: the same work the bridge refuses as busy, plus a closed link. */
export function goalBlocked(state: State, q: Pick<QueueState, "items" | "owed" | "steer" | "applying" | "asked" | "wanted" | "failed">): boolean {
  return state.connection !== "open"
    || state.stopped !== null
    || state.running
    || activeCompact(state) !== null
    || activeGoal(state) !== null
    || state.switching.length > 0
    || approvalWaiting(state, true)
    || state.asks.length > 0
    || state.safety?.pending != null
    || state.safety?.changing != null
    || state.reportedSafety?.pending != null
    || state.reportedSafety?.changing != null
    || q.steer !== null
    || q.applying !== null
    || q.owed
    || q.items.length > 0
    || q.asked !== null
    || (q.wanted !== null && !q.failed)
    || state.messages.some((m) => !m.id.startsWith("m-") && (m.awaitingWrite || m.promptStatus === "pending" || m.promptStatus === "held"));
}

type DialogResult = GoalResultCode | "not_sent";

function GoalDialog({ client, opener, onClose }: {
  client: Pick<Client, "send">;
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const state = useOwner((s) => s);
  const owner = useOwnerStore();
  const queue = queueOf(owner);
  const q = useZustand(queue.store, (s) => s);
  const goal = state.goal;
  const currentText = goal?.state === "set" ? goal.text : null;
  const [masked] = useState(() => currentText?.includes("[REDACTED") ?? false);
  const [draft, setDraft] = useState(() => (masked ? "" : currentText ?? ""));
  // Opened again before the last change was answered: that answer belongs to this dialog now.
  const [pending, setPending] = useState<string | null>(() => owner.getState().goalSent);
  const [code, setCode] = useState<DialogResult | null>(null);
  const base = useId();
  const titleId = `${base}-title`;
  const bodyId = `${base}-body`;
  const fieldId = `${base}-field`;
  const countId = `${base}-count`;
  const busyId = `${base}-busy`;
  const maskedId = `${base}-masked`;
  const resultId = `${base}-result`;

  // Told on unmount too: a dialog that goes away with its screen must not count as open.
  useLayoutEffect(() => {
    owner.getState().noteGoalDialog(true);
    return () => owner.getState().noteGoalDialog(false);
  }, [owner]);

  const result = state.goalResult;
  const busyBlocked = useRef(false);
  const trimmed = useMemo(() => goalText(draft), [draft]);
  const count = useMemo(() => [...trimmed].length, [trimmed]);
  const over = count > MAX_GOAL_CHARS;
  // Letters of more than one byte reach chela's other limit first, below the number the counter shows.
  const tooBig = useMemo(() => !over && goalBytes(trimmed) > MAX_GOAL_BYTES, [over, trimmed]);
  const unchanged = currentText !== null && trimmed === currentText.trim();
  const blocked = useMemo(() => goalBlocked(state, q), [state, q]);
  useEffect(() => {
    if (pending === null || result === null || result.request !== pending) return;
    setPending(null);
    if (result.code === "done") {
      busyBlocked.current = false;
      onClose();
    } else {
      busyBlocked.current = false;
      setCode(result.code);
    }
  }, [pending, result, onClose, blocked]);
  useEffect(() => {
    if (code !== "busy") return;
    // The refusal can come before the page knows of the work behind it (a message just written, another
    // window's change): the line goes once that work was seen and is over.
    if (blocked) busyBlocked.current = true;
    else if (busyBlocked.current) {
      busyBlocked.current = false;
      setCode(null);
    }
  }, [blocked, code]);
  const waiting = pending !== null;
  const saveOff = trimmed === "" || over || tooBig || unchanged || blocked || waiting;
  const removeOff = blocked || waiting;
  // The dialog's own change blocks the next one, but that is not what the person has to wait for.
  const closed = state.stopped !== null || state.connection !== "open";
  const busy = !closed && ((blocked && !waiting) || code === "busy");
  const unsure = code !== null && code !== "busy" && code !== "not_sent" && code !== "refused";
  const message = closed
    ? `${unsure ? `${t("goal.not_changed")} ` : ""}${t("goal.closed")}`
    : busy
      ? t("goal.busy")
      : code === "not_sent"
        ? t("goal.not_sent")
        : code === "refused"
          ? t("goal.refused")
          : unsure
            ? t("goal.uncertain")
            : null;
  const calm = busy || (closed && !unsure);
  const messageId = calm ? busyId : resultId;

  const submit = (text: string) => {
    if (blocked || waiting) return;
    const request = newRequest();
    owner.getState().noteGoal(request);
    const sent = client.send({ type: "set_goal", request, text });
    if (sent !== true) {
      owner.setState({ goalSent: null });
      setCode("not_sent");
      return;
    }
    setCode(null);
    setPending(request);
  };

  return (
    <Dialog labelledBy={titleId} describedBy={bodyId} opener={opener} onClose={onClose}>
      <div data-goal-dialog className="flex flex-col gap-3 p-5">
        <h2 id={titleId} className="m-0 text-base font-semibold">{t("goal.title")}</h2>
        <p id={bodyId} className="m-0 text-13 text-text2">{t("goal.body")}</p>
        {masked && <p id={maskedId} className="m-0 text-13 text-warn">{t("goal.masked")}</p>}
        <label htmlFor={fieldId} className="text-13 font-semibold">{t("goal.field")}</label>
        <FieldArea id={fieldId} data-autofocus rows={4} value={draft} placeholder={t("goal.hint")}
          aria-invalid={over || tooBig || undefined} aria-describedby={masked ? `${countId} ${maskedId}` : countId}
          onChange={(event) => { setDraft(event.target.value); if (code === "busy") setCode(null); }} />
        <p id={countId} className={`m-0 text-xs ${over || tooBig ? "text-warn" : "text-muted"}`}>
          {`${count.toLocaleString("en")} / 2,000${tooBig ? ` · ${t("goal.too_big")}` : ""}`}
        </p>
        <span aria-live="polite" className="sr-only">{over ? t("goal.too_long") : tooBig ? t("goal.too_big") : ""}</span>
        {message !== null && (
          <p id={messageId} role={calm ? "status" : "alert"}
            className={`m-0 text-13 ${calm ? "text-text2" : "text-warn"}`}>{message}</p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {goal?.state === "set" && (
            <Button variant="secondary" size="sm" className="me-auto"
              aria-disabled={removeOff || undefined}
              aria-describedby={message !== null && blocked ? messageId : undefined}
              onClick={() => { if (!removeOff) submit(""); }}>{t("goal.remove")}</Button>
          )}
          <Button variant="secondary" size="sm" onClick={onClose}>{t(waiting ? "goal.close" : "goal.cancel")}</Button>
          <Button size="sm" aria-disabled={saveOff || undefined}
            aria-describedby={message !== null && blocked ? messageId : undefined}
            onClick={() => { if (!saveOff) submit(trimmed); }}>{t("goal.save")}</Button>
        </div>
      </div>
    </Dialog>
  );
}

/** One line above the message box while a goal is set, with its edit button. */
export function GoalLine({ interactive }: { interactive: boolean }) {
  const { t } = useTranslation();
  const goal = useOwner((s) => s.goal);
  const stopped = useOwner((s) => s.stopped !== null);
  const connection = useOwner((s) => s.connection);
  const notChanged = useOwner((s) => s.goalNotChanged);
  const openGoal = useGoalEditor();
  if (!interactive) return null;
  const shown = goal?.state === "set" && !stopped ? goal : null;
  if (shown === null && !notChanged) return null;
  const canEdit = !stopped && connection !== "failed" && connection !== "terminal" && openGoal !== null;
  const edit = canEdit ? (
    <IconButton aria-label={t("goal.edit")} title={t("goal.edit")} className="shrink-0"
      onClick={(event) => openGoal?.(event.currentTarget)}>
      <Icon name="edit" size={14} />
    </IconButton>
  ) : null;
  return (
    <div data-goal-line className="px-4 pb-1.5 text-13">
      {shown !== null && (
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-muted"><Icon name="goal" size={14} /></span>
          <span className="shrink-0 text-muted">{t("goal.label")}</span>
          <span className="min-w-0 truncate text-text2" title={shown.text}>{shown.text}</span>
          {edit && <span className="ms-auto">{edit}</span>}
        </div>
      )}
      {notChanged && (
        <div className="flex min-w-0 items-center gap-1.5">
          <p role="alert" className="m-0 min-w-0 text-xs text-warn">{t("goal.not_changed")}</p>
          {shown === null && edit && <span className="ms-auto">{edit}</span>}
        </div>
      )}
      {shown !== null && shown.saved === false && <p className="m-0 text-xs text-warn">{t("goal.unsaved")}</p>}
    </div>
  );
}
