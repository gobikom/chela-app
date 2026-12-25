import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { Helper, Step } from "../bridge/store";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Disclosure } from "../ui/Disclosure";
import { Icon } from "../ui/icons";
import { useCopy } from "./CopyButton";
import { STATUS_KEY, clock, helperElapsed } from "./helper-time";

/**
 * What the chat knows about this task's helpers, from the task's store (Chat fills it). `request` is "Show in chat" from the Helpers
 * pane: the card of that step opens and takes focus, then `consume` clears it. `model` says how a model id reads (an id the
 * app does not list reads as the id itself; "—" is for no id at all). Without a provider (a bare TurnSteps) no step has a helper, so every step is a plain row.
 */
export type HelpersView = {
  helpers: Helper[];
  request: { id: string; n: number } | null;
  consume: () => void;
  model: (id: string | null) => string;
};
export const HelpersContext = createContext<HelpersView>({ helpers: [], request: null, consume: () => {}, model: () => "—" });

/** The helper a step belongs to (the step's id is the one the bridge sent as `helper_started.step`); the newest if an id was ever reused. */
export const helperOfStep = (helpers: Helper[], stepId: string): Helper | undefined => [...helpers].reverse().find((h) => h.step === stepId);

/**
 * A helper's model as text: how this app names it, or the id as chela sent it when the app does not list it ("—" only with no id).
 * One line that truncates, with the whole id in `title` (the repo's way to show what is cut off).
 */
export function HelperModel({ id, text }: { id: string | null; text: string }) {
  return <bdi dir="ltr" data-helper-model title={id ?? undefined} className="inline-block max-w-[14rem] truncate align-bottom">{text}</bdi>;
}

/** The steps whose card is open, kept by `TurnSteps` across the end of the turn (the rows are redrawn then, under the summary). */
export const ExpandedContext = createContext<Set<string> | null>(null);

/** A helper's name: a custom agent's own name (only one chela listed; left-to-right), else the fixed words of its kind. */
export function HelperName({ helper }: { helper: Pick<Helper, "agent" | "kind"> }) {
  const { t } = useTranslation();
  return helper.agent !== null
    ? <bdi dir="ltr" className="font-mono">{helper.agent}</bdi>
    : <>{t(`workspace.helpers.kind.${helper.kind}`)}</>;
}

/** "7 tools · last: search": the progress words of a running helper; null before chela has reported any. */
export function progressText(h: Pick<Helper, "tools" | "last">, t: TFunction): string | null {
  if (h.tools === null) return null;
  const tools = t("chat.helper.tools", { count: h.tools });
  return h.last === null ? tools : `${tools} · ${t("chat.helper.last", { tool: t(`chat.helper.tool.${h.last}`) })}`;
}

/** The status line: "Running · 7 tools · last: search · 0:42", or "Done · 1:13". Plain text, never a live region. */
export function statusLine(h: Helper, now: number, t: TFunction): string {
  const parts: string[] = [t(`workspace.helpers.status.${STATUS_KEY[h.status]}`)];
  if (h.status === "running") {
    const progress = progressText(h, t);
    if (progress !== null) parts.push(progress);
  }
  parts.push(clock(helperElapsed(h, now)));
  return parts.join(" · ");
}

/** A decorative state mark; the status is always said in words beside it (1.4.1). The spinner stops under reduced motion (2.3.3). */
function Mark({ status }: { status: Helper["status"] }) {
  if (status === "running") {
    return <span aria-hidden="true" className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />;
  }
  // A background helper is neither running here nor stopped: a still, neutral mark (no spinner).
  const [glyph, tone] = status === "ok" ? ["✓", "text-ok"] : status === "error" || status === "timeout" ? ["✗", "text-bad"] : status === "background" ? ["→", "text-text2"] : ["■", "text-text2"];
  return <span aria-hidden="true" className={`w-3.5 shrink-0 text-center ${tone}`}>{glyph}</span>;
}

const SECTION_LABEL = "m-0 text-12.5 font-semibold text-text2";
const TEXT_BOX = "whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-13";

/** What the helper was asked: the model's own short description and its prompt (text nodes only, wrapped; a long prompt shows its first lines until "Show all"). */
function Asked({ helper }: { helper: Helper }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const label = useId();
  const body = useId();
  const prompt = helper.prompt;
  const long = prompt !== null && (prompt.length > 180 || prompt.split("\n").length > 4);
  return (
    <div role="group" aria-labelledby={label} data-helper-asked>
      <p id={label} className={SECTION_LABEL}>{t("chat.helper.asked")}</p>
      {helper.description !== null && <p dir="auto" className={`mt-1 mb-0 ${TEXT_BOX} text-fg`}>{helper.description}</p>}
      {prompt !== null && (
        <>
          <p id={body} dir="auto" className={`mt-1 mb-0 ${TEXT_BOX} text-text2 ${long && !all ? "line-clamp-4" : ""}`}>{prompt}</p>
          {long && (
            <Button variant="ghost" size="sm" aria-expanded={all} aria-controls={body} onClick={() => setAll(!all)}>
              {t(all ? "chat.helper.show_less" : "chat.helper.show_all")}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

/** The helper's final answer (its text, never markup), scrollable at most 240 px, with Copy; or the reason there is none. */
function Answer({ helper, stepRunning }: { helper: Helper; stepRunning: boolean }) {
  const { t } = useTranslation();
  const label = useId();
  const [fail, setFail] = useState(false);
  const { copied, copy } = useCopy(() => helper.answer ?? "", () => {
    setFail(false);
    return (result) => setFail(result === "failed");
  });
  // The reading area is a tab stop only when it overflows (the keyboard can then scroll it); otherwise it is just text.
  const box = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (el) setOverflow(el.scrollHeight > el.clientHeight);
  }, [helper.answer]);
  const answer = helper.answer;
  return (
    <div role="group" aria-labelledby={label} data-helper-answer>
      <p id={label} className={SECTION_LABEL}>{t("chat.helper.answer")}</p>
      {answer !== null ? (
        <>
          <div ref={box} dir="auto" role="group" aria-label={t("chat.helper.answer_label")} tabIndex={overflow ? 0 : undefined}
            className={`mt-1 max-h-60 overflow-auto rounded-md border border-line-subtle bg-ctl px-2 py-1 text-fg ${TEXT_BOX}`}>
            {answer}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={copy}>{t("chat.helper.copy")}</Button>
            {/* Said because the person asked for it; always mounted so the words are announced when they appear. */}
            <span role="status" className={`text-12.5 ${fail ? "text-warn" : "text-muted"}`}>{copied ? t("copy.copied") : fail ? t("copy.failed") : ""}</span>
          </div>
        </>
      ) : (
        <p className="mt-1 mb-0 text-13 text-muted">
          {helper.background ? t("chat.helper.answer_background")
            : helper.status === "running" || stepRunning ? t("chat.helper.answer_pending")
            : helper.status === "ok" ? t("chat.helper.answer_empty") : t("chat.helper.answer_none")}
        </p>
      )}
    </div>
  );
}

/** One `agent` tool call that started a helper: a live card (name, what it was asked, progress) that opens in place to its details. */
export function HelperCard({ step, helper, now }: { step: Step; helper: Helper; now: number }) {
  const { t } = useTranslation();
  const { request, consume, model } = useContext(HelpersContext);
  const expanded = useContext(ExpandedContext);
  const [open, setOpenState] = useState(() => expanded?.has(step.id) ?? false);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    if (next) expanded?.add(step.id);
    else expanded?.delete(step.id);
  };
  const head = useRef<HTMLButtonElement>(null);
  const lineId = useId();
  // "Show in chat" from the Helpers pane: open this card and put the keyboard on its header.
  useEffect(() => {
    if (request?.id !== step.id) return;
    setOpen(true);
    head.current?.focus();
    head.current?.scrollIntoView?.({ block: "nearest" });
    consume();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `setOpen` only writes this card's own state and the shared set
  }, [request, step.id, consume]);
  const elapsed = statusLine(helper, now, t);
  return (
    <li data-step={step.status} data-helper-card={helper.status} className="list-none">
      <Card pad="xs" className="my-0.5">
        <Disclosure ref={head} variant="row" open={open} onToggle={() => setOpen(!open)} describedBy={lineId} label={(
          <>
            <Mark status={helper.status} />
            <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center text-muted"><Icon name="sparkle" size={14} /></span>
            <span className="flex min-w-0 flex-1 flex-col py-0.5">
              <span className="text-13 text-fg [overflow-wrap:anywhere]">
                <span className="font-medium"><HelperName helper={helper} /></span>
                {helper.description !== null && <>{" · "}<bdi dir="auto">{helper.description}</bdi></>}
              </span>
              {/* The button's name is the kind and the description: stable. The changing line (state, counts, clock) is its description. */}
              <span id={lineId} aria-hidden="true" data-helper-line className="text-12.5 tabular-nums text-text2">{elapsed}</span>
            </span>
          </>
        )}>
          <div className="mx-1 mb-1 mt-1 flex flex-col gap-3 border-t border-line-subtle pt-2" role="group" aria-label={t("chat.helper.details_label")}>
            {(helper.description !== null || helper.prompt !== null) && <Asked helper={helper} />}
            <Answer helper={helper} stepRunning={step.status === "running"} />
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-13">
              <dt className="text-muted">{t("chat.helper.model")}</dt>
              <dd className="m-0 min-w-0 text-fg"><HelperModel id={helper.model} text={model(helper.model)} /></dd>
              <dt className="text-muted">{t("chat.helper.time")}</dt>
              <dd className="m-0 tabular-nums text-fg">{clock(helperElapsed(helper, now))}</dd>
              <dt className="text-muted">{t("chat.helper.tools_used")}</dt>
              <dd className="m-0 tabular-nums text-fg">{helper.tools ?? "—"}</dd>
              <dt className="text-muted">{t("chat.helper.status")}</dt>
              <dd className="m-0 text-fg">{t(`workspace.helpers.status.${STATUS_KEY[helper.status]}`)}</dd>
            </dl>
          </div>
        </Disclosure>
      </Card>
    </li>
  );
}

/**
 * One polite line that says only when a helper starts and when it ends (4.1.3): the progress counts and the ticking clock are plain text
 * and never reach a screen reader. Always mounted, so the words are announced when they appear; helpers already there at mount are not read.
 */
export function HelperAnnouncer() {
  const { t } = useTranslation();
  const { helpers } = useContext(HelpersContext);
  const seen = useRef<Map<number, Helper["status"]> | null>(null);
  const [said, setSaid] = useState({ n: 0, text: "" });
  useEffect(() => {
    const before = seen.current;
    seen.current = new Map(helpers.map((h) => [h.number, h.status]));
    if (before === null) return;
    const lines: string[] = [];
    for (const h of helpers) {
      const was = before.get(h.number);
      const what = h.description ?? (h.agent ?? t(`workspace.helpers.kind.${h.kind}`));
      if (was === undefined && h.status === "running") lines.push(t("chat.helper.announce_started", { what }));
      else if (was === "running" && h.status !== "running") lines.push(t(`chat.helper.announce_${STATUS_KEY[h.status]}`, { what }));
    }
    // A new element each time, so the same words for a second helper are announced again.
    if (lines.length > 0) setSaid((s) => ({ n: s.n + 1, text: lines.join(" ") }));
  }, [helpers, t]);
  return <div role="status" className="sr-only" data-helper-announce><span key={said.n}>{said.text}</span></div>;
}
