import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useOwner } from "../bridge/owner";
import type { Message, ModelNote } from "../bridge/store";
import { useSection } from "../layout/AppShell";
import { SwitchModelContext } from "../layout/TaskModelMenu";
import { modelLabel } from "../layout/model-choice";
import { namedProvider, toldBySwitch } from "../layout/model-switch";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";

/** A notice's buttons sit under its words (the mockup): beside them, two buttons squeeze the words into a column. */
const Actions = ({ children }: { children: ReactNode }) => <div className="mt-1 flex flex-wrap gap-2">{children}</div>;

/** The company for the bracketed "Now using X (company)" line, never with brackets inside brackets. */
function bracketCompany(provider: ModelNote["provider"], t: TFunction): string {
  const full = t(`ai.provider.${provider}`);
  if (provider === "claude_code") return t("chat.claude_code");
  return full.replace(/\s*[（(][^()（）]*[)）]\s*$/, "");
}

/** "Now using X (company)". */
function useNoteText(): (note: ModelNote) => string {
  const { t } = useTranslation();
  return useCallback((note: ModelNote) => namedProvider(note.provider)
    ? t("model.now_using", { model: modelLabel(note.model), company: bracketCompany(note.provider, t) || t(`ai.provider.${note.provider}`) })
    : t("model.now_using_plain", { model: modelLabel(note.model) }), [t]);
}

/** The lines in the chat that say from where on another model answers: the ones standing after message `after`. */
export function ModelNotes({ after }: { after: string | null }) {
  const notes = useOwner((s) => s.modelNotes);
  const text = useNoteText();
  return <>{notes.filter((note) => note.after === after).map((note) => (
    <p key={`${note.after}-${note.model}`} data-model-note className="my-4 flex items-center gap-3 text-xs text-muted">
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
      <span className="min-w-0 text-center [overflow-wrap:anywhere]"><span aria-hidden="true">✦ </span>{text(note)}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
    </p>
  ))}</>;
}

/**
 * What is happening with a change of model, above the message box: the queued change, why one did not happen, and a first
 * reply that failed on the new model. Always mounted, so each is announced as it appears. `compact` (an approval waits):
 * one line each, no buttons, so the approval keeps the room.
 */
export function ModelSwitchStatus({ canSend, compact = false, onRetry }: {
  canSend: boolean;
  compact?: boolean;
  /** Send this message again. */
  onRetry: (message: Message) => void;
}) {
  const { t } = useTranslation();
  const noteText = useNoteText();
  const choose = useContext(SwitchModelContext);
  const model = useOwner((s) => s.taskInfo?.model ?? null);
  const provider = useOwner((s) => s.taskInfo?.provider ?? null);
  const open = useOwner((s) => s.connection === "open" && s.stopped === null);
  const running = useOwner((s) => s.running);
  const queued = useOwner((s) => s.switching.at(-1)?.model ?? null);
  const failure = useOwner((s) => s.switchFailure);
  const unanswered = useOwner((s) => s.unanswered);
  const messages = useOwner((s) => s.messages);
  const lastNote = useOwner((s) => s.modelNotes.at(-1) ?? null);
  // Switching away and straight back removes the visual note; it must still be announced as the model now in use.
  const seenModel = useRef<{ model: string; provider: ModelNote["provider"] } | null>(null);
  const [announced, setAnnounced] = useState("");
  useEffect(() => {
    if (model === null || provider === null) return;
    const before = seenModel.current;
    seenModel.current = { model, provider };
    if (before === null || (before.model === model && before.provider === provider)) return;
    if (lastNote !== null && lastNote.model === model && lastNote.provider === provider) return;
    setAnnounced(noteText({ after: null, from: "", model, provider }));
  }, [model, provider, lastNote, noteText]);
  const { newTask, show, setSettingsTab } = useSection();
  const prompt = [...messages].reverse().find((m) => m.role === "user");
  // A message that carried an earlier chat is not rebuilt from the bubble: no "Try again" for it.
  const canRetry = prompt !== undefined && prompt.note === undefined;
  const old = model === null ? "" : modelLabel(model);

  let body = null;
  // The failure in one line, for the compact form.
  let brief = "";
  if (open && failure && model !== null) {
    const name = modelLabel(failure.to);
    const still = t("model.still", { old });
    const again = <Button variant="secondary" size="sm" disabled={!canSend} onClick={(event) => choose?.(failure.to, event.currentTarget)}>{t("model.retry")}</Button>;
    brief = failure.code === "sign_in_required" ? t("model.signin", { model: name })
      : failure.code === "restart_required" ? t("model.restart", { model: name })
        : failure.code === "queue_full" ? t("model.busy")
          : failure.code === "invalid_model" ? t("model.invalid", { model: name })
            : failure.code === "build_failed" ? t("model.build_failed", { model: name }) : t("model.failed");
    if (failure.code === "sign_in_required") {
      body = (
        <Notice tone="warn" title={brief}>
          {still}
          <Actions><Button variant="secondary" size="sm" onClick={() => { show("settings"); setSettingsTab("ai"); }}>{t("model.signin_button")}</Button></Actions>
        </Notice>
      );
    } else if (failure.code === "restart_required") {
      body = (
        <Notice tone="warn" title={brief}>
          {still}
          {newTask && <Actions><Button variant="secondary" size="sm" disabled={newTask.startingReason !== null} onClick={() => newTask.openWithModel()}>{t("model.new_task")}</Button></Actions>}
        </Notice>
      );
    } else if (failure.code === "queue_full") {
      body = <Notice tone="warn" title={brief}>{still}<Actions>{again}</Actions></Notice>;
    } else {
      body = (
        <Notice tone="bad" title={brief}>
          {still}
          {failure.code === "unknown" && <span>{t("model.check_update")}</span>}
          <Actions>{again}</Actions>
        </Notice>
      );
    }
  } else if (open && unanswered && !running) {
    const from = modelLabel(unanswered.from);
    // The reply's own card is left out where this says it all: then why it failed is said here.
    const failed = [...messages].reverse().find((m) => m.role === "assistant");
    const why = failed?.failure && failed.failure !== "unknown" && toldBySwitch(failed.failure, failed.failureDetail) ? failed.failure : null;
    body = (
      <Notice tone="warn" title={t("model.no_answer", { model: modelLabel(unanswered.to) })}>
        {why && <span data-model-why>{t(`err.${why}.title`)}</span>}
        {t(canRetry ? "model.no_answer_body" : "model.no_answer_body_back", { old: from })}
        <Actions>
          <Button size="sm" disabled={!canSend} onClick={(event) => choose?.(unanswered.from, event.currentTarget)}>{t("model.go_back", { old: from })}</Button>
          {canRetry && <Button variant="secondary" size="sm" disabled={!canSend} onClick={() => onRetry(prompt)}>{t("model.retry")}</Button>}
        </Actions>
      </Notice>
    );
  }
  // Chosen again while queued, the model in use is the answer: nothing is left to say.
  const waiting = open && queued !== null && model !== null && queued !== model;
  const noteLine = lastNote !== null && lastNote.model === model && lastNote.provider === provider ? noteText(lastNote) : announced;
  return (
    <div role="status" data-model-status className={body || waiting ? "flex flex-col gap-1 px-4 pb-2" : "sr-only"}>
      {waiting && <p className="m-0 text-sm text-muted">{t(running ? "model.queued" : "model.changing", { model: modelLabel(queued), old })}</p>}
      {compact ? body && <p className="m-0 text-sm text-muted">{brief}</p> : body}
      {noteLine && <span className="sr-only">{noteLine}</span>}
    </div>
  );
}
