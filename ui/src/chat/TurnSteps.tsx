import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Step, TurnSummary } from "../bridge/store";
import { FOCUS_INSET } from "../ui/Button";
import { Badge } from "../ui/Badge";
import { Icon, type IconName } from "../ui/icons";
import { kindOfStep, stepText } from "./tool-labels";
import { Thinking, useSecondClock } from "./Thinking";
import type { ToolKind } from "../protocol";

/** The glyph of each kind of tool: an icon, or `$` for a command. Decorative: the label says it in words. */
const KIND_ICON: Record<ToolKind, IconName | "$"> = {
  search: "search", read: "doc", edit: "edit", command: "$", web: "search", connector: "sliders", skill: "sparkle", agent: "sparkle", other: "settings",
};

const ROW = `flex min-h-7 w-full items-center gap-2 rounded-md px-1 text-start text-13 text-text2 ${FOCUS_INSET}`;

/** The state mark of a row: a spinner while it runs (still, without motion), then ✓, ✗ or ■. Decorative; the words say the rest. */
function State({ status }: { status: Step["status"] }) {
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

/** One tool call. A row that has something to show (a command, the last lines of its result) opens on click, Enter or Space. */
function StepRow({ step, now }: { step: Step; now: number }) {
  const { t } = useTranslation();
  const body = useId();
  const kind = kindOfStep(step);
  const { label } = stepText(step, t);
  const command = kind === "command" ? step.detail?.subject : undefined;
  const more = kind === "command" ? step.detail?.more_lines : undefined;
  const hasBody = command !== undefined || step.output !== undefined;
  // A running command starts open (the person sees what is being run); the person's own choice then wins.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = hasBody && (chosen ?? (step.status === "running" && kind === "command"));
  const seconds = Math.max(0, Math.round(((step.endedAt ?? now) - step.startedAt) / 1000));
  const diff = step.detail?.added !== undefined || step.detail?.removed !== undefined;
  const head = (
    <>
      <State status={step.status} />
      <Kind kind={kind} />
      {/* A path or command is the person's own text, in any script: `bdi` keeps its direction from bleeding into the label. */}
      <bdi dir="auto" className={`min-w-0 truncate ${step.status === "running" ? "chela-shimmer" : ""}`}>{label}</bdi>
      {diff && (
        <Badge className="font-mono">
          {step.detail?.added !== undefined && <span className="text-ok">{`+${step.detail.added}`}</span>}
          {step.detail?.removed !== undefined && <span className="text-bad">{`−${step.detail.removed}`}</span>}
        </Badge>
      )}
      {kind === "command" && step.status !== "error" && <span aria-hidden="true" className="shrink-0 text-muted">{t("chat.step.seconds", { seconds })}</span>}
      {hasBody && <span aria-hidden="true" className={`ms-auto inline-flex shrink-0 text-muted ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={12} /></span>}
    </>
  );
  return (
    <li data-step={step.status} className="list-none">
      {hasBody ? (
        <button type="button" aria-expanded={open} aria-controls={body} onClick={() => setChosen(!open)} className={`${ROW} hover:bg-ctl hover:text-fg`}>{head}</button>
      ) : <div className={ROW}>{head}</div>}
      <div id={body} hidden={!open}>
        {open && (
          <div className="mb-2 ms-6 max-h-40 overflow-auto rounded-lg border border-line-subtle bg-bg px-2.5 py-2 font-mono text-xs leading-relaxed text-text2">
            {command !== undefined && (
              <div className="text-fg"><span className="text-muted">$ </span><bdi dir="auto">{command}</bdi></div>
            )}
            {more !== undefined && <div className="text-muted">{t("chat.step.more_lines", { count: more })}</div>}
            {step.output?.split("\n").map((line, i) => <div key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]"><bdi dir="auto">{line}</bdi></div>)}
          </div>
        )}
      </div>
    </li>
  );
}

/** The step rows, oldest first, on a quiet rule at the left (the timeline). Not a live region: the words are read when the person reaches them. */
function StepList({ steps, now, label }: { steps: Step[]; now: number; label: string }) {
  return <ul aria-label={label} className="mb-1.5 ms-1.5 flex flex-col gap-0.5 border-s-2 border-line-subtle ps-3">{steps.map((step) => <StepRow key={step.id} step={step} now={now} />)}</ul>;
}

/**
 * What chela is doing in the running turn and what it did in the last one (#467): "Thinking… Ns" while it has nothing to show,
 * one row per tool call, and at the end a single "Worked for Ns · N steps" row that opens the same rows again. A step that
 * failed stays in the list and is counted. Shown for the task chat only; the text comes from the bridge's bounded detail.
 */
export function TurnSteps({ steps, summary, running, since, thinking, clean }: {
  steps: Step[];
  summary: TurnSummary | null;
  running: boolean;
  since: number | null;
  /** No reply text yet and nothing waiting on the person: the "Thinking…" header is shown. */
  thinking: boolean;
  /** The last turn ended cleanly (✓); otherwise the summary carries ■. */
  clean: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const list = useId();
  const now = useSecondClock(running && (thinking || steps.some((s) => s.status === "running")));
  if (running) {
    return (
      <div data-turn-steps="running">
        {thinking && since !== null && <Thinking since={since} now={now} />}
        {steps.length > 0 && <StepList steps={steps} now={now} label={t("chat.steps_label")} />}
      </div>
    );
  }
  if (summary === null || summary.steps === 0) return null;
  return (
    <div data-turn-steps="done" className="mb-1.5">
      <button type="button" aria-expanded={open} aria-controls={list} onClick={() => setOpen(!open)}
        className={`-ms-1.5 inline-flex items-center gap-2 rounded-md px-1.5 py-0.5 text-13 text-muted hover:bg-ctl hover:text-fg ${FOCUS_INSET}`}>
        <span aria-hidden="true">{clean ? "✓" : "■"}</span>
        <span>
          {t("chat.worked", { seconds: summary.seconds, count: summary.steps })}
          {summary.failed > 0 && <span className="text-bad">{t("chat.worked_failed", { count: summary.failed })}</span>}
        </span>
        <span aria-hidden="true" className={`inline-flex ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={12} /></span>
      </button>
      <div id={list} hidden={!open}>{open && <StepList steps={steps} now={now} label={t("chat.steps_label")} />}</div>
    </div>
  );
}
