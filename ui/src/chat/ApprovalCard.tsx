import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { spoofable } from "../bridge/management";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { approvalReply, type ApprovalAsk } from "../bridge/store";

/**
 * Whether the card offers chela's masked `action` behind "Show the actual command" (Q1 = B: that text is the thing
 * being consented to, chela's own display copy with secrets masked, not diagnostics). It is offered only for an ask
 * the bridge flags `action_masked`; any other ask gets a fixed "details aren't available" line instead. `false` is
 * fallback F1: no disclosure and no line, the card keeps its fixed title, caution line and the two buttons. `reason`
 * and the tool string are never shown either way.
 */
export const SHOW_APPROVAL_DETAILS = true;

/** Longest action text shown whole, in characters (code points). A longer one shows its head and tail only. */
export const ACTION_LIMIT = 2000;
/** How much of a long action's start and end is shown (together exactly `ACTION_LIMIT`). */
export const ACTION_HEAD = 1200;
export const ACTION_TAIL = ACTION_LIMIT - ACTION_HEAD;

/**
 * How long a card ignores Allow and Deny after it appears (#251): when one answered card goes away the next one takes
 * its place, so the second click of a double-click must not answer a card nobody has read yet.
 */
export const ARMING_MS = 600;

/** Line breaks and tabs: a multi-line action can hide a second command below the first, so it is never drawn. */
const MULTI_LINE = /[\n\r\t\u2028\u2029]/;

/** What the expanded details show: a refusal line, the whole text, or its head and tail with a hidden count. */
export type ActionView =
  | { kind: "unsafe" }
  | { kind: "whole"; text: string }
  | { kind: "cut"; head: string; tail: string; hidden: number };

/** How an action may be drawn. Anything that could disguise itself (control, bidi, blank or line-break characters) is refused. */
export function actionView(text: string): ActionView {
  if (spoofable(text) || MULTI_LINE.test(text)) return { kind: "unsafe" };
  if (text.length <= ACTION_LIMIT) return { kind: "whole", text };
  const chars = Array.from(text);
  if (chars.length <= ACTION_LIMIT) return { kind: "whole", text };
  return {
    kind: "cut",
    head: chars.slice(0, ACTION_HEAD).join(""),
    tail: chars.slice(chars.length - ACTION_TAIL).join(""),
    hidden: chars.length - ACTION_LIMIT,
  };
}

/** The Allow shortcut as this platform's keyboard writes it (approvals happen on Linux, where there is no ⌘). */
function allowKeys(): string {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  return /Mac|iPhone|iPad/.test(platform) ? "⌘⏎" : "Ctrl ⏎";
}

/** v6 `kbd`: the shortcut hint inside a button. Full colour (no opacity) so it keeps the button's contrast. */
function Kbd({ children }: { children: string }) {
  return (
    <kbd aria-hidden="true" className="rounded-[5px] border border-current px-[5px] py-px font-mono text-[10.5px] font-normal leading-[1.3]">
      {children}
    </kbd>
  );
}

const button =
  "inline-flex min-h-[34px] items-center justify-center gap-2 whitespace-nowrap rounded-[10px] text-[13.5px] " +
  "motion-safe:transition-colors aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

const pre = "m-0 whitespace-pre-wrap rounded-[12px] border border-line bg-bg px-3.5 py-3 font-mono text-xs leading-[1.6] text-text2 [overflow-wrap:anywhere]";

/**
 * The oldest open ask (v6 `.apv.r-low` for every kind: D6 has no risk levels, so no red or medium variant). Only one
 * card is ever shown; `index` / `total` say how many wait behind it. Never logs or renders `reason`, the tool string,
 * raw ack text, or an action the bridge did not flag as chela's masked copy. No autofocus: the user may be typing in
 * the composer, so Chat announces the card and it never takes focus. ⌘⏎ / Ctrl+⏎ allows and Esc denies only while
 * focus is inside the card (Q9), so they can never fire from the composer, the palette or a dialog.
 */
export function ApprovalCard({ ask, index = 1, total = 1, client, showDetails = SHOW_APPROVAL_DETAILS, armingMs = ARMING_MS, onFocusLost }: {
  ask: ApprovalAsk;
  /** This card's place in the turn's open asks (1-based) and how many there are. */
  index?: number;
  total?: number;
  client: Pick<Client, "send">;
  showDetails?: boolean;
  /** The arming delay; tests of everything else pass 0 (armed at once). */
  armingMs?: number;
  /** Called when the card goes away while it held focus, so focus is not dropped on the page body. */
  onFocusLost?: () => void;
}) {
  const { t } = useTranslation();
  const owner = useOwnerStore();
  // Only this card's own answer disables it; a refusal of it (store `REPLY_REFUSED`) clears it, and no other card's.
  const sending = useOwner((s) => s.answering === ask.id);
  // Stop reached the bridge: chela is ending the turn, which settles this ask. Nothing more is sent for it.
  const stopping = useOwner((s) => s.stopSent);
  const title = useId();
  const details = useId();
  const position = useId();
  const partial = useId();
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState(armingMs <= 0);
  const focused = useRef(false);
  const lost = useRef(onFocusLost);
  lost.current = onFocusLost;

  // Each card arms itself after it mounts: Chat keys it by ask id, so the next ask is a new card and arms again.
  useEffect(() => {
    if (armingMs <= 0) return;
    const timer = setTimeout(() => setArmed(true), armingMs);
    return () => clearTimeout(timer);
  }, [armingMs]);

  // The card unmounts when its ask resolves; if it held focus, hand focus back instead of leaving it on <body>.
  useEffect(() => () => {
    if (focused.current && (document.activeElement === null || document.activeElement === document.body)) lost.current?.();
  }, []);

  // Not armed yet: clicks and keys are ignored, but the buttons do not flash disabled for that moment.
  const blocked = sending || stopping;
  const answer = (decision: "once" | "reject") => {
    if (blocked || !armed) return;
    const s = owner.getState();
    // Bound to this card by its nonce (#251); null once the card is gone, so a late click sends nothing.
    const reply = approvalReply(s, ask.id, decision);
    if (reply === null) return;
    // Clear a stale refusal so a repeat of the same code is seen as a new one.
    owner.setState({ error: null });
    if (client.send(reply)) owner.getState().noteAnswer(ask.id);
    else owner.getState().fail("approval_not_sent");
  };

  const text = ask.action;
  const visible = showDetails && ask.masked && text.trim() !== "";
  const view = visible ? actionView(text) : null;
  // The action cannot be read in full: steer to Deny, and only a deliberate click (no shortcut) allows it.
  const notWhole = view !== null && view.kind !== "whole";

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Never act mid-composition (Thai and other IMEs use Enter and Esc to finish a word).
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return;
    const deny = event.key === "Escape" && !event.metaKey && !event.ctrlKey;
    const allow = event.key === "Enter" && (event.metaKey || event.ctrlKey);
    if (!deny && !allow) return;
    event.preventDefault();
    event.stopPropagation();
    if (allow && notWhole) return;
    answer(allow ? "once" : "reject");
  };

  return (
    // The group only listens for its two shortcuts while focus is already on one of its own controls.
    <section role="group" aria-labelledby={total > 1 ? `${title} ${position}` : title} data-approval-card="" data-armed={armed || undefined}
      onKeyDown={onKeyDown}
      onFocus={() => { focused.current = true; }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next)) focused.current = false;
      }}
      className="mb-4 flex min-w-0 flex-col gap-[10px] rounded-[16px] border border-warn/35 bg-gradient-to-b from-warn/[.06] to-transparent p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-warn/[.12] px-[9px] py-0.5 text-xs font-semibold leading-normal text-warn">
          <span aria-hidden="true" className="w-3 text-center text-[11px] leading-none">!</span>
          {t("approval.chip")}
        </span>
        {total > 1 && <span id={position} className="text-xs text-muted">{t("approval.position", { index, total })}</span>}
      </div>
      <h2 id={title} className="m-0 text-base font-semibold leading-[1.4]">{t(`approval.title.${ask.kind}`)}</h2>
      <p className="m-0 text-[13.5px] text-text2">{t(`approval.caution.${ask.kind}`)}</p>
      {notWhole && <p id={partial} className="m-0 text-[13.5px] text-warn">{t(view?.kind === "unsafe" ? "approval.unsafe_details" : "approval.partial")}</p>}
      {visible && (
        <>
          <button type="button" aria-expanded={open} aria-controls={details} aria-disabled={sending || undefined}
            onClick={() => { if (!sending) setOpen((v) => !v); }}
            className="inline-flex min-h-[28px] items-center self-start whitespace-nowrap rounded-[8px] border border-control bg-transparent px-2 text-[13px] text-muted hover:bg-ctl-h hover:text-fg aria-disabled:cursor-not-allowed aria-disabled:opacity-50">
            {t(open ? "approval.hide" : "approval.show")}
          </button>
          {open && view !== null && (
            <div id={details} className="flex min-w-0 flex-col gap-1">
              {view.kind === "unsafe" ? <p className="m-0 text-[13.5px] text-warn">{t("approval.unsafe_details")}</p> : (
                <>
                  {view.kind === "whole" ? (
                    <pre className={pre}><bdi dir="ltr">{view.text}</bdi></pre>
                  ) : (
                    <>
                      <pre className={pre}><bdi dir="ltr">{view.head}</bdi></pre>
                      <p className="m-0 text-xs text-warn">{t("approval.hidden_chars", { count: view.hidden })}</p>
                      <pre className={pre}><bdi dir="ltr">{view.tail}</bdi></pre>
                    </>
                  )}
                  <p className="m-0 text-xs text-muted">{t("approval.masked_note")}</p>
                </>
              )}
            </div>
          )}
        </>
      )}
      {showDetails && !ask.masked && <p className="m-0 text-xs text-muted">{t("approval.no_details")}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-disabled={blocked || undefined}
          aria-keyshortcuts={notWhole ? undefined : "Meta+Enter Control+Enter"}
          aria-describedby={notWhole ? partial : undefined}
          onClick={() => answer("once")}
          className={`${button} bg-accent px-4 font-bold text-accent-fg hover:shadow-[0_0_18px_0_hsl(var(--accent)/0.35)]`}>
          {t("approval.allow")} {!notWhole && <Kbd>{allowKeys()}</Kbd>}
        </button>
        {sending && <span role="status" className="text-[13px] text-muted">{t("approval.sending")}</span>}
        {stopping && !sending && <span role="status" className="text-[13px] text-muted">{t("approval.stopping")}</span>}
        <span className="grow" />
        <button type="button" aria-disabled={blocked || undefined} aria-keyshortcuts="Escape" onClick={() => answer("reject")}
          className={`${button} border border-control bg-ctl px-3.5 font-medium text-bad hover:bg-ctl-h`}>
          {t("approval.deny")} <Kbd>Esc</Kbd>
        </button>
      </div>
      <p className="m-0 text-xs text-muted">{t("approval.deny_hint")}</p>
    </section>
  );
}
