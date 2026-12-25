import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Step, TurnSummary } from "../bridge/store";
import { Disclosure } from "../ui/Disclosure";
import { Badge } from "../ui/Badge";
import { Icon, type IconName } from "../ui/icons";
import { kindOfStep, stepText } from "./tool-labels";
import { TurnStatus, useSecondClock } from "./Thinking";
import type { TurnStatusView } from "./turn-status";
import type { ToolKind } from "../protocol";
import { ExpandedContext, HelperCard, HelpersContext, helperOfStep } from "./HelperCard";

/** The glyph of each kind of tool: an icon, or `$` for a command. Decorative: the label says it in words. */
const KIND_ICON: Record<ToolKind, IconName | "$"> = {
  search: "search", read: "doc", edit: "edit", command: "$", web: "globe", web_search: "search", connector: "sliders", skill: "sparkle", agent: "sparkle", other: "settings",
};

const ROW = "flex min-h-7 w-full items-center gap-2 rounded-md px-1 text-start text-13 text-text2";

/** The state mark of a row: a spinner while it runs (still, without motion), then ✓, ✗ or ■. Decorative; the words say the rest. */
function State({ status }: { status: Step["status"] }) {
  const { t } = useTranslation();
  if (status === "unknown") {
    // No ✓ and no ✗: chela did not say how it ended. A quiet dot; the sentence is for hover and for screen readers.
    return (
      <span className="w-3.5 shrink-0 text-center text-muted" title={t("chat.step.unknown")}>
        <span aria-hidden="true">•</span>
        <span className="sr-only">{t("chat.step.unknown")}</span>
      </span>
    );
  }
  if (status === "running") {
    return <span aria-hidden="true" className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />;
  }
  const [glyph, tone] = status === "ok" ? ["✓", "text-ok"] : status === "error" ? ["✗", "text-bad"] : ["■", "text-text2"];
  return <span aria-hidden="true" className={`w-3.5 shrink-0 text-center ${tone}`}>{glyph}</span>;
}

function Kind({ kind }: { kind: ToolKind }) {
  const icon = KIND_ICON[kind];
  return (
    <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center text-muted">
      {icon === "$" ? <span className="font-mono text-12.5">$</span> : <Icon name={icon} size={14} />}
    </span>
  );
}

/** One tool call: a plain row; an `agent` call that started a helper is its live card instead. A command row opens to show the command text the bridge sent (bounded, #476); a tool's output never reaches the page. */
function StepRow({ step, now }: { step: Step; now: number }) {
  const { helpers } = useContext(HelpersContext);
  const helper = helperOfStep(helpers, step.id);
  return helper ? <HelperCard step={step} helper={helper} now={now} /> : <PlainStepRow step={step} />;
}

function PlainStepRow({ step }: { step: Step }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const kind = kindOfStep(step);
  const { label } = stepText(step, t);
  const diff = step.detail?.added !== undefined || step.detail?.removed !== undefined;
  const content = (
    <>
      <State status={step.status} />
      <Kind kind={kind} />
      {/* A file name or program is the person's own text, in any script: `bdi` keeps its direction from bleeding into the label. */}
      <bdi dir="auto" className={`min-w-0 truncate ${step.status === "running" ? "chela-shimmer" : ""}`}>{label}</bdi>
      {diff && (
        <Badge className="font-mono">
          {step.detail?.added !== undefined && <span className="text-ok">{`+${step.detail.added}`}</span>}
          {step.detail?.removed !== undefined && <span className="text-bad">{`−${step.detail.removed}`}</span>}
        </Badge>
      )}
    </>
  );
  if (!step.command) {
    return <li data-step={step.status} className="list-none"><div className={ROW}>{content}</div></li>;
  }
  return (
    <li data-step={step.status} className="list-none">
      <Disclosure variant="row" open={open} onToggle={() => setOpen(!open)} label={content}>
        {/* The command is the model's text: a text node only, left-to-right, wrapped, never markup. */}
        <pre className="ms-9 mb-1 mt-0.5 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line-subtle bg-ctl px-2 py-1 font-mono text-12.5 text-fg"><bdi dir="ltr">{step.command}</bdi></pre>
      </Disclosure>
    </li>
  );
}

/** The step rows, oldest first, on a quiet rule at the left (the timeline). Not a live region: the words are read when the person reaches them. */
function StepList({ steps, label, now }: { steps: Step[]; label: string; now: number }) {
  return <ul aria-label={label} className="mb-1.5 ms-1.5 flex flex-col gap-0.5 border-s-2 border-line-subtle ps-3">{steps.map((step) => <StepRow key={step.id} step={step} now={now} />)}</ul>;
}

/**
 * What chela is doing in the running turn and what it did in the last one (#467): a text-only status line ("Running python3…", "Waiting for your OK") while no reply text is there,
 * one row per tool call (a command row opens to its command text), and at the end a single "Worked for Ns · N steps" row that opens the same rows again. A step that
 * failed stays in the list and is counted. Shown for the task chat only; the text comes from the bridge's bounded detail.
 */
export function TurnSteps({ steps, summary, running, since, status, clean }: {
  steps: Step[];
  summary: TurnSummary | null;
  running: boolean;
  since: number | null;
  /** The status line to show (no reply text yet), or null when there is none. */
  status: TurnStatusView | null;
  /** The last turn ended cleanly (✓); otherwise the summary carries ■. */
  clean: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { helpers, request } = useContext(HelpersContext);
  // The steps whose helper card the person has open: kept here so a card they were reading stays open when the turn ends and the rows are redrawn under the summary.
  const expanded = useRef(new Set<string>()).current;
  const now = useSecondClock(running && ((status !== null && status.kind !== "waiting") || steps.some((s) => s.status === "running") || helpers.some((h) => h.status === "running")));
  // Keyboard focus inside the running rows (an expanded command row, say) would be lost when the turn ends and the
  // list is replaced by the collapsed summary: it moves to the summary's button instead.
  const rowsRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLButtonElement>(null);
  const wasRunning = useRef(running);
  const focusSummary = useRef(false);
  if (wasRunning.current && !running) {
    // Read before the commit removes the rows: the focus is still where the person left it.
    focusSummary.current = !!rowsRef.current?.contains(document.activeElement);
  }
  wasRunning.current = running;
  useEffect(() => {
    if (!running && expanded.size > 0) setOpen(true);
    if (!running && focusSummary.current) {
      focusSummary.current = false;
      summaryRef.current?.focus();
    }
  }, [running, expanded]);
  // "Show in chat" for a helper of a finished turn: its rows sit under the collapsed summary, so that opens first (the card then opens itself).
  const requested = request !== null && steps.some((s) => s.id === request.id);
  useEffect(() => {
    if (requested && !running) setOpen(true);
  }, [requested, running]);
  if (running) {
    return (
      <div data-turn-steps="running" ref={rowsRef}>
        {status !== null && since !== null && <TurnStatus since={since} now={now} status={status} />}
        {steps.length > 0 && <ExpandedContext.Provider value={expanded}><StepList steps={steps} label={t("chat.steps_label")} now={now} /></ExpandedContext.Provider>}
      </div>
    );
  }
  if (summary === null || summary.steps === 0) return null;
  return (
    <div data-turn-steps="done" className="mb-1.5">
      <Disclosure ref={summaryRef} open={open} onToggle={() => setOpen(!open)} label={(
        <span className="inline-flex items-center gap-2">
          <span aria-hidden="true">{clean ? "✓" : "■"}</span>
          <span>
            {t("chat.worked", { seconds: summary.seconds, count: summary.steps })}
            {summary.failed > 0 && <span className="text-bad">{t("chat.worked_failed", { count: summary.failed })}</span>}
          </span>
        </span>
      )}>
        <ExpandedContext.Provider value={expanded}><StepList steps={steps} label={t("chat.steps_label")} now={now} /></ExpandedContext.Provider>
      </Disclosure>
    </div>
  );
}
