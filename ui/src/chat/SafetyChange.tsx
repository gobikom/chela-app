import { createContext, useCallback, useContext, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { activeCompact, activeGoal } from "../bridge/store";
import { AllowAllDialog } from "../layout/AllowAll";
import type { SafetyLevel, SandboxPreset, UiCommand } from "../protocol";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { IconButton } from "../ui/IconButton";
import { Notice } from "../ui/Notice";

/**
 * Changing Safety in an open chat (#559). The bridge owns the level, the waiting change and whether a change is possible:
 * everything here draws what it said and sends what the person picked.
 */
/** "Try again without asking": only the page knows what waits there to be asked for. */
export type WithoutAsking = { type: "without_asking"; level: SafetyLevel };
export type SafetyActions = {
  /** Pick `level`. "Allow all" asks first, every time; `opener` gets the focus back. */
  request: (level: SafetyLevel, opener: HTMLElement | null) => void;
  send: (command: Extract<UiCommand, { type: "cancel_safety" | "safety_now" | "dismiss_safety" }> | WithoutAsking) => boolean;
};
const Actions = createContext<SafetyActions | null>(null);
export const useSafetyActions = () => useContext(Actions);

export function SafetyChangeProvider({ send, children }: { send: (command: UiCommand | WithoutAsking) => boolean; children: ReactNode }) {
  const folder = useOwner((s) => s.taskInfo?.folder ?? "");
  const [confirming, setConfirming] = useState<{ level: SafetyLevel; opener: HTMLElement | null } | null>(null);
  const request = useCallback((level: SafetyLevel, opener: HTMLElement | null) => {
    if (level.sandbox === "allow-all") setConfirming({ level: { sandbox: "allow-all", ask: false }, opener });
    else send({ type: "set_safety", ...level, confirm_allow_all: false });
  }, [send]);
  return (
    <Actions.Provider value={{ request, send }}>
      {children}
      {confirming !== null && (
        <AllowAllDialog change folder={folder} opener={confirming.opener} onCancel={() => setConfirming(null)}
          onConfirm={() => { setConfirming(null); send({ type: "set_safety", ...confirming.level, confirm_allow_all: true }); }} />
      )}
    </Actions.Provider>
  );
}

const NAMES: Record<SandboxPreset, string> = {
  "read-only": "safety.read_only",
  "workspace-write": "safety.workspace_write",
  "danger-full-access": "safety.short.danger-full-access",
  "allow-all": "safety.allow_all",
};

export function useLevelName() {
  const { t } = useTranslation();
  return (sandbox: SandboxPreset) => t(NAMES[sandbox]);
}

// Both flags can be set on the same change. Use one warning, retaining the specific
// Allow all wording when the bridge says it applies. Neither flag identifies individual commands.
function warningFor({ leftAllowAll, mayRun }: { leftAllowAll: boolean; mayRun: boolean }) {
  return leftAllowAll ? "safety.change.left_allow_all" : mayRun ? "safety.change.may_run" : null;
}

/** The lines in the log saying the level changed, after the message that was last then. */
export function SafetyNotes({ after }: { after: string | null }) {
  const { t } = useTranslation();
  const name = useLevelName();
  const notes = useOwner((s) => s.safetyNotes);
  // Repeated changes keep only the latest "started under Allow all" line, never one under every change.
  const latestLeft = [...notes].reverse().find((note) => note.leftAllowAll)?.id;
  return <>{notes.filter((note) => note.after === after).map((note) => {
    const { id, level } = note;
    const warning = warningFor(note);
    const shown = warning === "safety.change.left_allow_all" && id !== latestLeft ? null : warning;
    return (
      <div key={id} data-safety-changed className="my-4 text-center text-xs text-muted">
        <p className="m-0 flex items-center justify-center gap-1.5">
          <span aria-hidden="true" className={level.sandbox === "allow-all" ? "text-warn" : undefined}><Icon name={level.sandbox === "allow-all" ? "alert" : "shield"} size={14} /></span>
          <span className="min-w-0 [overflow-wrap:anywhere]">{t(level.ask ? "safety.change.changed_ask" : "safety.change.changed", { level: name(level.sandbox) })}</span>
        </p>
        {shown && <p data-left-allow-all={shown === "safety.change.left_allow_all" ? "" : undefined}
          data-may-run={shown === "safety.change.may_run" ? "" : undefined}
          className="m-0 mt-1 text-warn [overflow-wrap:anywhere]">{t(shown)}</p>}
      </div>
    );
  })}</>;
}

/** Says a change out loud: the line itself is in the log, which is not live. Only one that happens while this is mounted. */
function ChangeAnnouncer() {
  const { t } = useTranslation();
  const name = useLevelName();
  const last = useOwner((s) => s.safetyNotes.at(-1));
  const [before] = useState(() => last?.id ?? 0);
  const warning = last && warningFor(last);
  return (
    <p role="status" data-safety-announce className="sr-only">
      {last && last.id > before && [
        t(last.level.ask ? "safety.change.changed_ask" : "safety.change.changed", { level: name(last.level.sandbox) }),
        warning && t(warning),
      ].filter(Boolean).join(" ")}
    </p>
  );
}

/**
 * Above the message box: a waiting change, the change being made, and one that did not happen. The status region is
 * always mounted, so each row is announced as it appears; the alert is there only for a failure. `compact` (an approval waits): no explanation line, so the approval keeps the room.
 */
export function SafetyStatus({ composer, compact = false }: { composer: string; compact?: boolean }) {
  const { t } = useTranslation();
  const name = useLevelName();
  const actions = useSafetyActions();
  const id = useId();
  const safety = useOwner((s) => s.safety);
  const open = useOwner((s) => s.connection === "open" && s.stopped === null);
  const hide = useOwner((s) => s.hideSafetyFailure);
  // The row (and the button pressed) goes away: the focus goes to the message box first.
  const toBox = () => document.getElementById(composer)?.focus();
  const level = safety?.level;
  const pending = safety && safety.changing === null && open ? safety.pending : null;
  const failed = safety && safety.changing === null && safety.pending === null ? safety.failed : null;
  // Only the asking differs: the words are about that, not about a level that stays.
  const askOnly = (to: SafetyLevel) => level !== undefined && to.sandbox === level.sandbox;
  // Safety can wait on the command, a reply, a summary or a goal change at the same time.
  const onCommand = safety?.on_command === true;
  const summarizing = useOwner((s) => activeCompact(s) !== null);
  const runningReply = useOwner((s) => s.running);
  const goalWaiting = useOwner((s) => activeGoal(s) !== null) && !runningReply && !summarizing;
  // chela cannot ask, so a level that asks was refused: the other way on is to stop wishing for it, in this chat.
  const cannotAsk = failed?.outcome === "cannot_ask";
  // It did not say whether it can: nothing is offered but another try.
  const unanswered = failed?.outcome === "ask_unanswered";
  const withoutAsking = (to: SafetyLevel) => {
    const box = document.getElementById(composer);
    box?.focus();
    // Only this chat: the choice for new tasks stays. At the level in use this records it and clears the notice.
    actions?.send({ type: "without_asking", level: to });
  };
  const waitingAsk = (to: SafetyLevel) => to.ask
    ? (onCommand ? "safety.change.waiting_ask_on_command" : "safety.change.waiting_ask_on")
    : (onCommand ? "safety.change.waiting_ask_off_command" : "safety.change.waiting_ask_off");
  return (
    <>
      <ChangeAnnouncer />
      <div role="status" data-safety-status>
        {safety?.changing && open && <p className="m-0 px-4 pb-1 text-sm text-muted">{t("safety.change.changing")}</p>}
        {pending && level && (
          <div className="px-3">
            <Notice tone="warn" title={summarizing && !onCommand ? t("chat.compact_safety_wait") : goalWaiting && !onCommand ? t("goal.safety_wait") : askOnly(pending)
              ? t(waitingAsk(pending))
              : t(onCommand ? "safety.change.waiting_command" : "safety.change.waiting", { level: name(pending.sandbox) })}>
              {summarizing && onCommand && <span className="block">{t("chat.compact_safety_wait")}</span>}
              {goalWaiting && onCommand && <span className="block">{t("goal.safety_wait")}</span>}
              {safety?.command_left && <span data-command-left className="block">{t("safety.change.left_running")}</span>}
              {!compact && (
                <span id={`${id}-still`}>{askOnly(pending)
                  ? t(level.ask ? "safety.change.still_ask_on" : "safety.change.still_ask_off")
                  : t("safety.change.still", { level: name(level.sandbox) })}</span>
              )}
              <span className="mt-1 flex flex-wrap gap-2">
                <Button variant="secondary" size="sm" onClick={() => { toBox(); actions?.send({ type: "cancel_safety" }); }}>{t("safety.change.cancel")}</Button>
                <Button variant="secondary" size="sm" onClick={() => { toBox(); actions?.send({ type: "safety_now" }); }}>{t(summarizing || goalWaiting || !onCommand ? "safety.change.now" : safety?.command_left ? "safety.change.now_left" : "safety.change.now_command")}</Button>
              </span>
            </Notice>
          </div>
        )}
      </div>
      {failed && level && (
        <div role="alert" className="px-3">
            <Notice tone="bad"
              title={askOnly(failed.level) ? t("safety.change.failed_ask") : t("safety.change.failed", { level: name(failed.level.sandbox) })}
              action={<IconButton aria-label={t("safety.change.close")} onClick={() => { toBox(); if (!actions?.send({ type: "dismiss_safety" }) || !open || failed.outcome === "lost") hide(); }}><Icon name="x" size={14} /></IconButton>}>
              <span>{failed.outcome === "lost" ? t("safety.change.lost") : cannotAsk
                ? t("safety.change.cannot_ask", { level: name(level.sandbox) })
                : unanswered
                ? t(askOnly(failed.level) ? "safety.change.unanswered_ask" : "safety.change.unanswered", { level: name(level.sandbox) })
                : askOnly(failed.level)
                ? t(level.ask ? "safety.change.kept_ask_on" : "safety.change.kept_ask_off")
                : t("safety.change.kept", { level: name(level.sandbox) })}</span>
              {failed.outcome !== "lost" && safety?.changeable && open && (
                <span className="mt-1 flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => {
                    // The notice (and this button) goes away once chela answers: the message box gets the focus,
                    // at once or after the "Allow all" question.
                    const box = document.getElementById(composer);
                    if (failed.level.sandbox !== "allow-all") box?.focus();
                    actions?.request(failed.level, box);
                  }}>{t("safety.change.retry")}</Button>
                  {cannotAsk && (
                    <Button variant="secondary" size="sm" onClick={() => withoutAsking(failed.level)}>
                      {askOnly(failed.level) ? t("safety.ask_turn_off") : t("safety.change.without_ask")}
                    </Button>
                  )}
                </span>
              )}
            </Notice>
        </div>
      )}
    </>
  );
}
