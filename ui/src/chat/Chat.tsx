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
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { approvalWaiting } from "../bridge/attention";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { useSection } from "../layout/AppShell";
import { COMPOSER_BOX, SendGlyph } from "../layout/Composer";
import { useModelChoice } from "../layout/model-choice";
import type { Message } from "../bridge/store";
import { AgentStopped } from "../status/AgentStopped";
import { Button } from "../ui/Button";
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
function DraftKeeper({ keep, later }: { keep: { current: ((text: string, onlyIf?: string) => void) | null }; later: { current: string | null } }) {
  const aui = useAui();
  useEffect(() => {
    // `onlyIf`: clear/replace only while the composer still holds exactly that text (a late receipt must not eat new typing).
    keep.current = (text, onlyIf) => {
      if (onlyIf !== undefined && aui.composer().getState().text !== onlyIf) return;
      aui.composer().setText(text);
    };
    // A restore asked for while the composer was not mounted yet lands as soon as it is.
    if (later.current !== null) {
      const text = later.current;
      later.current = null;
      aui.composer().setText(text);
    }
    return () => {
      keep.current = null;
    };
  }, [aui, keep, later]);
  return null;
}

export function Chat({ client, composerId = "composer-input", interactive = true, taskScoped = false, showStopHint = true, bar, firstPrompt = null, firstPromptLost = false, firstPromptSent = false, firstPromptMessage = null, onFirstPromptSent, onFirstPromptDone }: {
  client: Pick<Client, "send" | "sendPrompt" | "retry">;
  composerId?: string;
  interactive?: boolean;
  taskScoped?: boolean;
  showStopHint?: boolean;
  /** The chips under the message box (a task's locked folder and Safety, its model, Skills). */
  bar?: ReactNode;
  /** The message Home started this task with: sent once when the connection opens, or put back as a draft. */
  firstPrompt?: string | null;
  /** The task cannot take it (it failed to start): show it back in this box with a notice. */
  firstPromptLost?: boolean;
  /** The socket took the message (it is not yet receipted). */
  firstPromptSent?: boolean;
  /** The store id of the user message this prompt became, so its receipt is read by id, never by text. */
  firstPromptMessage?: string | null;
  onFirstPromptSent?: (message: string | null) => void;
  /** The bridge's answer: "queued" (its `managed_prompt_queued` receipt, or the turn started) or "unknown" (no receipt). */
  onFirstPromptDone?: (receipt: "queued" | "unknown") => void;
}) {
  const { t } = useTranslation();
  const owner = useOwnerStore();
  const { messages, running, turnStartedAt, lastEnd, failure, stopped, error, connection, pendingApprovals, approvalStatus } = useOwner((s) => s);
  const last = messages[messages.length - 1];
  const silent = running && turnStartedAt !== null && (!last || last.role !== "assistant" || last.text === "");
  // A pending (unmarked) empty assistant placeholder would render an empty bubble: hide it until text arrives.
  // Once a turn ended without text it is marked incomplete and stays visible, so the end is never invisible.
  const shown = last && last.role === "assistant" && last.text === "" && !last.incomplete ? messages.slice(0, -1) : messages;

  const restoreLater = useRef<string | null>(null);
  const restoreDraft = useRef<((text: string, onlyIf?: string) => void) | null>(null);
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
      if (!client.send({ type: "interrupt" })) owner.getState().fail("interrupt_failed");
    },
  });

  // The first prompt of a task started from Home goes out once, as soon as the connection is open. The deck keeps its
  // own copy until the bridge receipts it (`managed_prompt_queued`, shown as promptStatus "queued", or the turn
  // starting). If it cannot be sent, or the task gives up before the receipt, it comes back as the draft.
  const firstHandled = useRef(false);
  const [notSent, setNotSent] = useState(false);
  useEffect(() => {
    if (firstPrompt === null) return;
    if (firstPromptSent) {
      // Already handed to the socket (this panel may have remounted): never send twice.
      firstHandled.current = true;
      if (firstPromptLost) {
        // The task gave up before the receipt and Home has a newer draft: the copy comes back here.
        owner.getState().fail("send_failed");
        setTimeout(() => restoreDraft.current?.(firstPrompt), 0);
        setNotSent(true);
        onFirstPromptDone?.("queued");
      }
      return;
    }
    if (firstHandled.current) return;
    const lost = firstPromptLost || stopped !== null || connection === "terminal" || connection === "failed";
    if (!lost && !(interactive && connection === "open")) return;
    firstHandled.current = true;
    const sent = lost ? false : client.sendPrompt ? client.sendPrompt(firstPrompt) : client.send({ type: "prompt", text: firstPrompt });
    if (sent !== true) {
      owner.getState().fail(sent === "too_long" ? "prompt_too_long" : "send_failed");
      setTimeout(() => restoreDraft.current?.(firstPrompt), 0);
      setNotSent(true);
      onFirstPromptDone?.("queued");
    } else if (client.sendPrompt) {
      onFirstPromptSent?.(owner.getState().messages.at(-1)?.id ?? null);
    } else {
      owner.getState().addUser(firstPrompt);
      onFirstPromptDone?.("queued");
    }
  }, [firstPrompt, firstPromptSent, firstPromptLost, interactive, connection, stopped, client, owner, onFirstPromptSent, onFirstPromptDone]);
  // The receipt is the bridge's `managed_prompt_queued` carrying the exact prompt id this client sent; the client turns it
  // into the message's promptStatus, and the message is found by its store id (never by text). No receipt in time
  // ("unknown") puts the copy in this composer with the notice; a late matching receipt still takes both away.
  const status = firstPrompt === null || !firstPromptSent || firstPromptMessage === null ? null
    : messages.find((m) => m.id === firstPromptMessage)?.promptStatus ?? null;
  const gaveBack = useRef(false);
  useEffect(() => {
    if (firstPrompt === null || firstPromptLost) return;
    if (status === "unknown" && !gaveBack.current) {
      gaveBack.current = true;
      setTimeout(() => { if (restoreDraft.current) restoreDraft.current(firstPrompt); else restoreLater.current = firstPrompt; }, 0);
      setNotSent(true);
      onFirstPromptDone?.("unknown");
    } else if (status === "queued") {
      if (gaveBack.current) {
        gaveBack.current = false;
        restoreDraft.current?.("", firstPrompt);
        setNotSent(false);
      }
      onFirstPromptDone?.("queued");
    }
  }, [status, firstPrompt, firstPromptLost, onFirstPromptDone]);

  // Polite one-shot announcement of how a reply ended; streamed chunks are never live.
  // It follows `lastEnd` (why the turn ended), never `running`, so an interrupted reply is not "finished".
  const [announce, setAnnounce] = useState("");
  useEffect(() => {
    setAnnounce(lastEnd === null ? "" : lastEnd === "failed" && failure
      ? t(`chat.failed.${failure}`)
      : t(lastEnd === "clean" ? "chat.reply_done" : "chat.reply_interrupted"));
  }, [lastEnd, failure, t]);

  const note =
    !interactive || stopped !== null ? null : connection !== "open" ? t(`status.${connection}`) : error ? t(`error.${error}`, { code: error, defaultValue: t("error.unknown", { code: error }) }) : null;
  const conversation = useRef<HTMLDivElement>(null);

  // The approval wait is its own status line, independent of `note`: an error or a failed Stop never hides it,
  // and it never hides them. It shows only for a live turn on an open socket (endTurn clears the ids otherwise).
  // Positive feedback only for a genuinely open, error-free connection with a live agent; never replaces
  // the stopped / error / retry text, and not a live region (the status lines above stay the only announcements).
  const connected = interactive && stopped === null && connection === "open" && !error;
  // The predicate is shared with the tab marker (bridge/attention.ts) so the two cannot drift.
  const waiting = approvalWaiting({ stopped, connection, approvalStatus, running, pendingApprovals }, interactive);
  const inputDisabled = !interactive || connection === "terminal";
  const composerProps = {
    disabled: inputDisabled,
    rows: 1,
    // A long draft grows to six lines, then scrolls inside the box: it must never push the page past the window.
    maxRows: 6,
    placeholder: t("chat.placeholder"),
    className: "min-h-[3rem] max-h-[10rem] w-full resize-none overflow-y-auto bg-transparent px-2 py-1.5 text-sm placeholder:text-muted focus:outline-none",
  };

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <DraftKeeper keep={restoreDraft} later={restoreLater} />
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
          {silent && <Thinking since={turnStartedAt} />}
          {stopped !== null && <AgentStopped taskScoped={taskScoped} showHint={showStopHint} />}
        </ThreadPrimitive.Viewport>
        {waiting && (
          <p role="status" className="px-4 pb-1 text-sm text-muted">
            {t("status.approval_pending")}
          </p>
        )}
        {notSent && <p role="alert" data-not-sent className="px-4 pb-1 text-sm text-warn">{t("home.not_sent")}</p>}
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
        <ComposerPrimitive.Root className={`m-3 ${COMPOSER_BOX} focus-within:outline focus-within:outline-2 focus-within:outline-accent`}>
          <label htmlFor={composerId} className="sr-only">
            {t("chat.input_label")}
          </label>
          {composerId === "composer-input"
            ? <ComposerPrimitive.Input id="composer-input" {...composerProps} />
            : <ComposerPrimitive.Input id={composerId} {...composerProps} />}
          <div className="flex items-end gap-1.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{bar}</div>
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
                  <SendGlyph />
                </Button>
              </ComposerPrimitive.Send>
            )}
          </div>
        </ComposerPrimitive.Root>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
