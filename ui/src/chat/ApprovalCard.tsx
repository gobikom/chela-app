import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { spoofable } from "../bridge/management";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { approvalReply, type ApprovalAsk } from "../bridge/store";
import { Button } from "../ui/Button";

import { shortcut as shortcuts } from "../layout/shortcuts";
import { SHOW_APPROVAL_DETAILS } from "./approval-details";
import { Badge } from "../ui/Badge";
import { noticeClasses } from "../ui/Notice";
import { ScrollFade } from "../ui/ScrollFade";

export { SHOW_APPROVAL_DETAILS };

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

/**
 * The shell command alone, out of chela's `bash: {"command":…}` text, only when nothing is lost by it; null means "show the
 * text as it is". chela writes `<tool>: <input as compact JSON>`, so anything but exactly that (another key, a key twice,
 * another spelling) differs from the re-written object. Masked, cut or undrawable text, raw or decoded, is never rewritten.
 * Only `bash`: `monitor_start` starts a background process, which the bare command would not say.
 */
export function plainCommand(ask: Pick<ApprovalAsk, "kind" | "action" | "masked">): string | null {
  if (ask.kind !== "command" || ask.masked || actionView(ask.action).kind !== "whole") return null;
  const json = /^bash: (\{.*\})$/.exec(ask.action)?.[1];
  if (json === undefined) return null;
  let command: unknown;
  try {
    command = (JSON.parse(json) as { command?: unknown }).command;
  } catch {
    return null;
  }
  if (typeof command !== "string" || command.trim() === "" || JSON.stringify({ command }) !== json) return null;
  return actionView(command).kind === "whole" ? command : null;
}

/** The Allow shortcut as this platform's keyboard writes it (⌘ on a Mac, Ctrl elsewhere). */
function allowKeys(): string {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  return /Mac|iPhone|iPad/.test(platform) ? "⌘⏎" : "Ctrl ⏎";
}

/** v6 `kbd`: the shortcut hint inside a button. Full colour (no opacity) so it keeps the button's contrast. */
function Kbd({ children }: { children: string }) {
  return (
    <kbd aria-hidden="true" className="rounded-sm border border-current px-[5px] py-px font-mono text-10.5 font-normal leading-[1.3]">
      {children}
    </kbd>
  );
}

const pre = "m-0 whitespace-pre-wrap px-3.5 py-3 font-mono text-xs leading-[1.6] text-text2 [overflow-wrap:anywhere]";

/**
 * Is `box` wholly inside the visible part of the scrolling log? (Measured at the moment it is asked.) A pixel of rounding
 * is allowed, and a box taller than the log counts once it fills it: no scroll could show more of it.
 */
function fullyInside(box: HTMLElement, log: HTMLElement): boolean {
  const a = box.getBoundingClientRect();
  const b = log.getBoundingClientRect();
  return (a.top >= b.top - 1 && a.bottom <= b.bottom + 1) || (a.top <= b.top + 9 && a.bottom >= b.bottom - 1);
}

/**
 * Bring a card's command (and its answers, when they fit below it) into view: the command box (or the card while its
 * details are hidden) stands 8px below the log's top, with the browser clamping a scroll past the end.
 */
export function revealApproval(log: HTMLElement, card: HTMLElement): void {
  const first = card.querySelector<HTMLElement>("[data-command-box]") ?? card;
  const logRect = log.getBoundingClientRect();
  const firstRect = first.getBoundingClientRect();
  const answers = card.querySelector<HTMLElement>("[data-approval-answers]");
  let margin = 8;
  if (answers) {
    const span = answers.getBoundingClientRect().bottom - firstRect.top;
    const available = logRect.bottom - logRect.top;
    if (span > available - margin && span <= available) margin = Math.max(0, available - span);
  }
  // Up to the next whole pixel: the browser snaps the position, and answers set flush with the bottom of the log must not
  // be left a fraction under it.
  log.scrollTop = Math.ceil(log.scrollTop + firstRect.top - logRect.top - margin - 0.01);
}

/**
 * The command's box: at most 7rem high (with the buttons it fits the smallest window), so a long command never pushes Allow and Deny away; it then scrolls by itself, is
 * a tab stop, and says that more is below. `onOverflow` tells the card that not all of the command is on screen.
 */
function CommandBox({ label, onOverflow, children }: { label: string; onOverflow: (overflows: boolean) => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      // Sideways too: a long run that cannot wrap (one long grapheme cluster) would otherwise be cut at the right unsaid.
      const more = el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
      setOverflows(more);
      onOverflow(more);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // A narrower window or larger text wraps more lines.
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    return () => watch.disconnect();
  }, [onOverflow]);
  return (
    // Named and a tab stop only when there is something to scroll to; otherwise it is just text.
    <ScrollFade scrollRef={box} to="bg" data-command-box="" role={overflows ? "group" : undefined} aria-label={overflows ? label : undefined} tabIndex={overflows ? 0 : undefined}
      className="max-h-28 rounded-xl border border-line bg-bg">
      {children}
    </ScrollFade>
  );
}

/**
 * The oldest open ask (v6 `.apv.r-low` for every kind: D6 has no risk levels, so no red or medium variant). Only one
 * card is ever shown; `index` / `total` say how many wait behind it. Never logs or renders `reason`, the tool string,
 * or raw ack text; the action is shown masked or not (Q1 = A, #260). No autofocus: the user may be typing in
 * the composer, so Chat announces the card and it never takes focus. ⌘⏎ / Ctrl+⏎ allows and Esc denies only while
 * focus is inside the card (Q9), so they can never fire from the composer, the palette or a dialog.
 */
export function ApprovalCard({ ask, index = 1, total = 1, client, showDetails = SHOW_APPROVAL_DETAILS, armingMs = ARMING_MS, onFocusLost, className = "" }: {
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
  /** Layout only (for example the gap to a step list below it). */
  className?: string;
}) {
  const { t } = useTranslation();
  const owner = useOwnerStore();
  // Only this card's own answer disables it; a refusal of it (store `REPLY_REFUSED`) clears it, and no other card's.
  const sending = useOwner((s) => s.answering === ask.id);
  // What an allowed command still cannot do, said where the decision is made: only for a command of a task that asks,
  // and only when chela is kept to the folder under a level that has that limit.
  const limit = useOwner((s) => {
    const info = s.taskInfo;
    if (ask.kind !== "command" || !info?.askCommands || !info.confined) return null;
    return info.sandbox === "read-only" ? "safety.ask_read" : info.sandbox === "workspace-write" ? "safety.ask_edit" : null;
  });
  // Stop reached the bridge: chela is ending the turn, which settles this ask. Nothing more is sent for it.
  const stopping = useOwner((s) => s.stopSent);
  const title = useId();
  const details = useId();
  const position = useId();
  const partial = useId();
  // A command is on screen from the start, so nobody allows it unseen (the person can still hide it). An unsafe one has
  // nothing to show but the warning already above, so it starts closed like every other kind.
  const [open, setOpen] = useState(() => ask.kind === "command" && actionView(ask.action).kind !== "unsafe");
  const [overflows, setOverflows] = useState(false);
  const long = useId();
  const [armed, setArmed] = useState(armingMs <= 0);
  const focused = useRef(false);
  const lost = useRef(onFocusLost);
  lost.current = onFocusLost;
  const root = useRef<HTMLElement>(null);
  const revealOnOpen = useRef(false);
  const [shownFirst, setShownFirst] = useState(false);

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

  // After Show, bring the command and its answers into view the same way a card's arrival does.
  useLayoutEffect(() => {
    if (!open || !revealOnOpen.current) return;
    revealOnOpen.current = false;
    const card = root.current;
    const log = card?.closest<HTMLElement>('[role="log"]');
    if (!card || !log) return;
    revealApproval(log, card);
    // The box's own overflow warning may still grow the card in the next commit; place it once more after that.
    const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => revealApproval(log, card)) : 0;
    return () => { if (frame) cancelAnimationFrame(frame); };
  }, [open]);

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
  const visible = showDetails && text.trim() !== "";
  const view = visible ? actionView(text) : null;
  const command = visible ? plainCommand(ask) : null;
  // The action cannot be read in full (not shown at all: blank or the F1 fallback; withheld; or cut): steer
  // to Deny, and only a deliberate click (no shortcut) allows it.
  const notWhole = view === null || view.kind !== "whole";
  // Part of the command is past the box's edge: say so, where the decision is made. Only a whole command can be read to
  // the end by scrolling; a cut one has its own line.
  const scrolls = open && overflows && view?.kind === "whole";
  const cut = view?.kind === "cut";
  // The Allow shortcut is offered only while the whole command is on screen (details open, nothing to scroll to); a click
  // is always possible.
  const shortcut = !notWhole && open && !overflows;
  const warning = view === null ? "approval.not_shown"
    : view.kind === "unsafe" ? "approval.unsafe_details" : open && overflows ? "approval.partial_scroll" : "approval.partial";
  // Why the command cannot be read in full. For a cut one it sits by the buttons: the box would push the top out of view.
  const caveat = notWhole && <p id={partial} className="m-0 text-13.5 text-warn">{t(warning)}</p>;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Never act mid-composition (Thai and other IMEs use Enter and Esc to finish a word).
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return;
    const deny = event.key === "Escape" && !event.metaKey && !event.ctrlKey;
    const allow = event.key === "Enter" && (event.metaKey || event.ctrlKey);
    if (!deny && !allow) return;
    event.preventDefault();
    event.stopPropagation();
    // A held key repeats: the repeat of the press that only showed the command must not allow it.
    if (allow && (!shortcut || event.repeat)) return;
    if (allow) {
      // Measure against the scrolling log now: never allow a command that is scrolled out of view. The first press
      // brings the command (and its answers, if they fit) into view and allows nothing.
      const section = root.current;
      const log = event.currentTarget.closest<HTMLElement>('[role="log"]');
      const box = section?.querySelector<HTMLElement>("[data-command-box]");
      if (section && log && box && !fullyInside(box, log)) {
        revealApproval(log, section);
        setShownFirst(true);
        return;
      }
    }
    answer(allow ? "once" : "reject");
  };

  return (
    // The group only listens for its two shortcuts while focus is already on one of its own controls.
    <section ref={root} role="group" aria-labelledby={total > 1 ? `${title} ${position}` : title} data-approval-card="" data-armed={armed || undefined}
      data-command-hidden={(ask.kind === "command" && !open && view !== null && view.kind !== "unsafe") || undefined}
      onKeyDown={onKeyDown}
      onFocus={() => { focused.current = true; }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next)) focused.current = false;
      }}
      className={noticeClasses({ tone: "warn", className: `min-w-0 flex-col items-stretch ${className}` })}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="warn">
          <span aria-hidden="true" className="w-3 text-center text-11 leading-none">!</span>
          {t("approval.chip")}
        </Badge>
        {total > 1 && <span id={position} className="text-xs text-muted">{t("approval.position", { index, total })}</span>}
      </div>
      <h3 id={title} className="m-0 text-base font-semibold leading-[1.4]">{t(`approval.title.${ask.kind}`)}</h3>
      <p className="m-0 text-13.5 text-text2">{t(`approval.caution.${ask.kind}`)}</p>
      {limit !== null && <p data-approval-limit className="m-0 text-13.5 text-text2">{t(limit)}</p>}
      {!cut && caveat}
      {visible && (
        <>
          <Button variant="secondary" size="sm" className="self-start whitespace-nowrap" aria-expanded={open} aria-controls={details} aria-disabled={sending || undefined}
            onClick={() => { if (!sending) { if (!open) revealOnOpen.current = true; setOpen((v) => !v); } }}>
            {t(open ? "approval.hide" : "approval.show")}
          </Button>
          {open && view !== null && (
            <div id={details} className="flex min-w-0 flex-col gap-1">
              {view.kind === "unsafe" ? <p className="m-0 text-13.5 text-warn">{t("approval.unsafe_details")}</p> : (
                <>
                  <CommandBox label={t("approval.box_label")} onOverflow={setOverflows}>
                    {view.kind === "whole" ? (
                      <pre className={pre}><bdi dir="ltr">{command ?? view.text}</bdi></pre>
                    ) : (
                      <>
                        <pre className={pre}><bdi dir="ltr">{view.head}</bdi></pre>
                        <p className="m-0 px-3.5 text-xs text-warn">{t("approval.hidden_chars", { count: view.hidden })}</p>
                        <pre className={pre}><bdi dir="ltr">{view.tail}</bdi></pre>
                      </>
                    )}
                  </CommandBox>
                  {/* A cut command is not "the exact command": only the note about hidden secrets stays true for it. */}
                  {(ask.masked || view.kind === "whole") && <p className="m-0 text-xs text-muted">{t(ask.masked ? "approval.masked_note" : "approval.raw_note")}</p>}
                </>
              )}
            </div>
          )}
        </>
      )}
      {cut && caveat}
      {scrolls && <p id={long} data-command-long="" className="m-0 text-13.5 text-warn">{t("approval.scroll")}</p>}
      <div data-approval-answers className="flex flex-wrap items-center gap-2">
        <Button className="whitespace-nowrap" aria-disabled={blocked || undefined}
          aria-keyshortcuts={shortcut ? shortcuts.allow.aria : undefined}
          aria-describedby={notWhole ? partial : scrolls ? long : undefined}
          onClick={() => answer("once")}>
          {t("approval.allow")} {shortcut && <Kbd>{allowKeys()}</Kbd>}
        </Button>
        <span className={sending || stopping ? "text-13 text-muted" : "sr-only"}>
          {sending ? t("approval.sending") : stopping ? t("approval.stopping") : ""}
        </span>
        {/* The first press only scrolled: said to those who cannot see it move. Mounted from the start, so it is announced. */}
        <span role="status" className="sr-only" data-approval-revealed>{shownFirst && !blocked ? t("approval.revealed") : ""}</span>
        <span className="grow" />
        <Button variant="danger" className="whitespace-nowrap" aria-disabled={blocked || undefined} aria-keyshortcuts={shortcuts.deny.aria} onClick={() => answer("reject")}>
          {t("approval.deny")} <Kbd>Esc</Kbd>
        </Button>
      </div>
      <p className="m-0 text-xs text-muted">{t("approval.deny_hint")}</p>
    </section>
  );
}
