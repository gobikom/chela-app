import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  useAui,
  useAuiState,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { approvalWaiting } from "../bridge/attention";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { useSection } from "../layout/AppShell";
import { useModelChoice } from "../layout/model-choice";
import { answerable, type Message } from "../bridge/store";
import { AgentStopped } from "../status/AgentStopped";
import { Button } from "../ui/Button";
import { ApprovalCard } from "./ApprovalCard";
import { Thinking } from "./Thinking";

const convert = (m: Message): ThreadMessageLike => ({
  id: m.id,
  role: m.role,
  content: [{ type: "text", text: m.text }],
  metadata: { custom: { incomplete: m.incomplete === true, promptStatus: m.promptStatus, failure: m.failure } },
});

const textOf = (message: AppendMessage) =>
  message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

function Bubble({ who }: { who: "chat.you" | "chat.chela" }) {
  const { t } = useTranslation();
  const incomplete = useAuiState((s) => (s.message.metadata.custom as { incomplete?: boolean } | undefined)?.incomplete === true);
  const promptStatus = useAuiState((s) => s.message.metadata.custom?.promptStatus as Message["promptStatus"]);
  const failure = useAuiState((s) => s.message.metadata.custom?.failure as Message["failure"]);
  const { show } = useSection();
  const { canChoose } = useModelChoice();
  const empty = useAuiState((s) => s.message.content.every((c) => c.type !== "text" || c.text === ""));
  const user = who === "chat.you";
  return (
    <MessagePrimitive.Root className={user ? "mb-4 flex flex-col items-end" : "mb-4"}>
      {user ? <p className="sr-only">{t(who)}</p> : (
        <p className="mb-1 flex items-center gap-1.5 text-xs text-muted">
          <span aria-hidden="true" className="font-mono text-accent">❯</span>{t(who)}
        </p>
      )}
      <div className={user ? "max-w-[80%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-line bg-raised px-4 py-3 text-sm"
        : "whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]"}>
        <MessagePrimitive.Parts />
      </div>
      {failure ? (
        <>
          <p className="text-xs text-warn">{t(`chat.failed.${failure}`)}</p>
          <p className="text-xs text-muted">
            {t(canChoose && (failure === "model_unavailable" || failure === "usage_limit")
              ? `chat.failed_hint_choice.${failure}` : `chat.failed_hint.${failure}`)}
          </p>
          {(failure === "model_unavailable" || failure === "sign_in_required" || failure === "usage_limit") && (
            <Button variant="ghost" className="mt-1 px-3 py-1 text-xs" onClick={() => show("ai_services", { focusHeading: true })}>
              {t("chat.open_ai_services")}
            </Button>
          )}
        </>
      ) : incomplete && <p className="text-xs text-warn">{t(empty ? "chat.incomplete_empty" : "chat.incomplete")}</p>}
      {promptStatus && <p role="status" className="text-xs text-muted">{t(`chat.prompt_${promptStatus}`)}</p>}
    </MessagePrimitive.Root>
  );
}
const UserMessage = () => <Bubble who="chat.you" />;
const AssistantMessage = () => <Bubble who="chat.chela" />;

/** Hands the composer to `onNew`, which runs outside the provider and must restore a lost draft. */
function DraftKeeper({ keep }: { keep: { current: ((text: string) => void) | null } }) {
  const aui = useAui();
  useEffect(() => {
    keep.current = (text) => aui.composer().setText(text);
    return () => {
      keep.current = null;
    };
  }, [aui, keep]);
  return null;
}

export function Chat({ client, composerId = "composer-input", interactive = true, taskScoped = false, showStopHint = true }: {
  client: Pick<Client, "send" | "sendPrompt" | "retry">;
  composerId?: string;
  interactive?: boolean;
  taskScoped?: boolean;
  showStopHint?: boolean;
}) {
  const { t } = useTranslation();
  const owner = useOwnerStore();
  const { messages, running, turnStartedAt, lastEnd, failure, stopped, error, connection, pendingApprovals, approvalStatus, asks, approvalOutcome, stoppedByYou } = useOwner((s) => s);
  const last = messages[messages.length - 1];
  // A card means chela waits on the user, not that it is thinking; it needs a live, open, interactive task.
  const cards = interactive && stopped === null && connection === "open" ? asks : [];
  const silent = cards.length === 0 && running && turnStartedAt !== null && (!last || last.role !== "assistant" || last.text === "");
  // A pending (unmarked) empty assistant placeholder would render an empty bubble: hide it until text arrives.
  // Once a turn ended without text it is marked incomplete and stays visible, so the end is never invisible.
  const shown = last && last.role === "assistant" && last.text === "" && !last.incomplete ? messages.slice(0, -1) : messages;

  const restoreDraft = useRef<((text: string) => void) | null>(null);
  const runtime = useExternalStoreRuntime<Message>({
    messages: shown,
    isRunning: running,
    isDisabled: stopped !== null || connection !== "open",
    convertMessage: convert,
    onNew: async (message) => {
      const text = textOf(message).trim();
      if (!text) return;
      const sent = client.sendPrompt ? client.sendPrompt(text) : client.send({ type: "prompt", text });
      if (sent !== true) {
        const reason = sent === "too_long" ? "prompt_too_long" : "send_failed";
        owner.getState().fail(reason);
        // assistant-ui clears the composer even when onNew rejects, so put the draft back.
        setTimeout(() => restoreDraft.current?.(text), 0);
        throw new Error(reason);
      }
      if (!client.sendPrompt) owner.getState().addUser(text);
    },
    onCancel: async () => {
      if (client.send({ type: "interrupt" })) owner.getState().noteStop();
      else owner.getState().fail("interrupt_failed");
    },
  });

  // Polite one-shot announcement of how a reply ended; streamed chunks are never live.
  // It follows `lastEnd` (why the turn ended), never `running`, so an interrupted reply is not "finished".
  const [announce, setAnnounce] = useState("");
  useEffect(() => {
    setAnnounce(lastEnd === null ? "" : lastEnd === "failed" && failure
      ? t(`chat.failed.${failure}`)
      : t(lastEnd === "clean" ? "chat.reply_done" : "chat.reply_interrupted"));
  }, [lastEnd, failure, t]);

  const note =
    !interactive || stopped !== null ? null : connection !== "open" ? t(`status.${connection}`) : error ? t(`error.${error}`, { defaultValue: t("error.unknown", { code: error }) }) : null;
  const conversation = useRef<HTMLDivElement>(null);

  // The status-only approval wait (a reconnect lost the ask, so no card) is its own status line, independent of `note`: an error or a failed Stop never hides it,
  // and it never hides them. It shows only for a live turn on an open socket (endTurn clears the ids otherwise).
  // Positive feedback only for a genuinely open, error-free connection with a live agent; never replaces
  // the stopped / error / retry text, and not a live region (the status lines above stay the only announcements).
  const connected = interactive && stopped === null && connection === "open" && !error;
  // The predicate is shared with the tab marker (bridge/attention.ts) so the two cannot drift.
  const waiting = approvalWaiting({ stopped, connection, approvalStatus, running, pendingApprovals }, interactive);
  // Polite one-shot announcement per ask; focus never moves (the user may be typing).
  const askId = cards[0]?.id;
  const [askAnnounce, setAskAnnounce] = useState("");
  useEffect(() => { setAskAnnounce(askId === undefined ? "" : t("approval.announce")); }, [askId, t]);
  const inputDisabled = !interactive || connection === "terminal";
  const composerProps = {
    disabled: inputDisabled,
    rows: 1,
    // A long draft grows to six lines, then scrolls inside the box: it must never push the page past the window.
    maxRows: 6,
    placeholder: t("chat.placeholder"),
    className: "min-h-[3rem] max-h-[10rem] flex-1 resize-none overflow-y-auto bg-transparent p-1 text-sm placeholder:text-muted focus:outline-none",
  };

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <DraftKeeper keep={restoreDraft} />
      <ThreadPrimitive.Root className="flex h-full flex-col">
        <ThreadPrimitive.Viewport
          ref={conversation}
          tabIndex={0}
          role="log"
          aria-label={t("chat.log")}
          aria-live="off"
          aria-busy={running}
          className="flex-1 overflow-y-auto p-4 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2"
        >
          <ThreadPrimitive.Empty>
            <div className="flex min-h-full flex-col items-center justify-center py-16 text-center">
              <h2 className="text-2xl font-semibold">{t("chat.empty_title")}</h2>
              <p className="mt-2 text-sm text-muted">{t("chat.empty")}</p>
            </div>
          </ThreadPrimitive.Empty>
          <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
          {cards.map((ask) => (
            <ApprovalCard key={ask.id} ask={ask} client={client} onFocusLost={() => document.getElementById(composerId)?.focus()} />
          ))}
          {silent && <Thinking since={turnStartedAt} />}
          {stopped !== null && <AgentStopped taskScoped={taskScoped} showHint={showStopHint} />}
        </ThreadPrimitive.Viewport>
        {waiting && cards.length === 0 && (
          <p role="status" className="px-4 pb-1 text-sm text-muted">
            {/* No card: either a reconnect lost the ask, or its id is one the app must never answer (#200). */}
            {t(pendingApprovals.some((id) => !answerable(id)) ? "approval.unanswerable" : "approval.lost")}
          </p>
        )}
        {interactive && approvalOutcome !== null && cards.length === 0 && (
          <p role="status" className="px-4 pb-1 text-sm text-muted">
            {approvalOutcome === "denied" && <span aria-hidden="true" className="mr-1.5 text-bad">✕</span>}
            {t(`approval.outcome.${approvalOutcome}`)}
          </p>
        )}
        {interactive && stoppedByYou && !running && (
          <p role="status" className="px-4 pb-1 text-sm text-muted">
            {/* v6: a Stop is ■, never ✓. */}
            <span aria-hidden="true" className="mr-1.5 text-text2">■</span>{t("chat.stopped_by_you")}
          </p>
        )}
        {connected && <p className="px-4 pb-1 text-sm text-muted"><span aria-hidden="true">✓</span> {t("status.connected")}</p>}
        {/* Always mounted: a region that appears already filled is often not announced. */}
        <p role="status" className={note ? "px-4 pb-1 text-sm text-warn" : "sr-only"}>
          {note}
        </p>
        {interactive && connection === "failed" && stopped === null && (
          <div className="px-4 pb-2">
            <Button variant="ghost" onClick={(event) => {
              if (document.activeElement === event.currentTarget) conversation.current?.focus();
              client.retry();
            }}>
              {t("status.retry")}
            </Button>
          </div>
        )}
        <div aria-live="polite" className="sr-only">
          {announce}
        </div>
        <div aria-live="polite" className="sr-only">
          {askAnnounce}
        </div>
        <ComposerPrimitive.Root className="m-3 flex shrink-0 items-end gap-2 rounded-md border border-control bg-raised p-3 focus-within:outline focus-within:outline-2 focus-within:outline-accent">
          <label htmlFor={composerId} className="sr-only">
            {t("chat.input_label")}
          </label>
          {composerId === "composer-input"
            ? <ComposerPrimitive.Input id="composer-input" {...composerProps} />
            : <ComposerPrimitive.Input id={composerId} {...composerProps} />}
          {running ? (
            <ThreadPrimitive.If running>
              <ComposerPrimitive.Cancel asChild disabled={inputDisabled}>
                <Button variant="ghost" shape="round">
                  <span className="sr-only">{t("chat.interrupt")}</span>
                  <svg aria-hidden="true" focusable="false" width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect width="12" height="12" rx="2" /></svg>
                </Button>
              </ComposerPrimitive.Cancel>
            </ThreadPrimitive.If>
          ) : (
            <ComposerPrimitive.Send asChild disabled={inputDisabled || messages.some((m) => m.promptStatus === "pending")}>
              <Button shape="round">
                <span className="sr-only">{t("chat.send")}</span>
                <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                  strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" /></svg>
              </Button>
            </ComposerPrimitive.Send>
          )}
        </ComposerPrimitive.Root>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
