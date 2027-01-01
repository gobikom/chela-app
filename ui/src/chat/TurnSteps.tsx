import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Step, TurnSummary } from "../bridge/store";
import { Disclosure } from "../ui/Disclosure";
import { Badge } from "../ui/Badge";
import { Icon, type IconName } from "../ui/icons";
import { useSection } from "../layout/AppShell";
import { useVisibleTask } from "../bridge/visible-task";
import type { SkillDetail } from "../bridge/store";
import { Button } from "../ui/Button";
import { kindOfStep, loadedSkillOf, stepText } from "./tool-labels";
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
      <>
        <span className="w-3.5 shrink-0 text-center text-muted" title={t("chat.step.unknown")}>
          <span aria-hidden="true">•</span>
          <span className="sr-only">{t("chat.step.unknown")}</span>
        </span>
        {" "}
      </>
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

/**
 * A "Loaded skill: name" step (chela loaded the skill the message named): a quiet row that opens to the skill's description,
 * read the same way the Skills page reads it, with "Open in Skills". The name and the description are third-party text: the
 * label (name included) sits in `<bdi dir="auto">` like every step row, the description is a text node only; neither is logged.
 *
 * The details slot is shared with the Skills page, so the row closes only a request it made itself: `ours` is the request
 * counter right after the row's own ask, and any later ask (the Skills page opening a skill, even the same one) moves it on.
 */
function LoadedSkillRow({ step, name }: { step: Step; name: string }) {
  const { t } = useTranslation();
  const { show, section } = useSection();
  const { info, skill, store } = useVisibleTask();
  const shown = useRef(section);
  shown.current = section;
  const [open, setOpen] = useState(false);
  // What was read here, kept so a page that opens another skill does not blank this row.
  const [seen, setSeen] = useState<SkillDetail | null>(null);
  const ours = useRef<number | null>(null);
  const source = info?.skillList?.items.find((item) => item.name === name)?.source ?? "other";
  const mine = skill?.name === name ? skill : null;
  const detail = mine ?? seen;
  useEffect(() => { if (mine) setSeen(mine); }, [mine]);
  const ask = () => {
    store?.getState().skillAsk(name, source !== "other");
    return store?.getState().skillSeq ?? null;
  };
  const release = () => {
    const state = store?.getState();
    // Not while another screen is up: the Skills page may be showing this very request (opened from the rail), and it is theirs now.
    if (state && shown.current === "tasks" && ours.current !== null && state.skillSeq === ours.current && state.skillDetail?.name === name) state.skillClose();
    ours.current = null;
  };
  // Leaving the row (the turn ended and its rows folded away) frees the slot if it still holds this row's own request.
  useEffect(() => release, []); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = () => {
    if (open) release();
    else ours.current = ask();
    setOpen(!open);
  };
  const openInSkills = () => {
    ask();
    ours.current = null; // the Skills page has it now
    show("skills", { focusHeading: true });
  };
  const { label } = stepText(step, t);
  const body = source === "other" ? <p>{t("skills.desc_other")}</p>
    : detail === null || detail.status === "loading" ? <p className="text-muted">{t("skills.desc_loading")}</p>
      : detail.status === "ok" ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{detail.description}</p>
        : detail.status === "none" ? <p>{t("skills.desc_none")}</p>
          : <p>{t("chat.step.skill_loaded_unavailable")}</p>;
  return (
    <li data-step={step.status} data-loaded-skill={name} className="list-none">
      <Disclosure variant="row" open={open} onToggle={toggle} label={(
        <>
          <State status={step.status} />
          <Kind kind="skill" />
          <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
        </>
      )}>
        <div className="mb-1.5 ms-9 mt-0.5 rounded-xl border border-card-line bg-card px-3 py-2.5 text-13 text-fg">
          <Badge>{t(`skills.source_${source}`)}</Badge>
          <div className="mt-1.5" role="status">{body}</div>
          {detail?.status === "ok" && <p className="mt-1.5 text-xs text-muted">{t("skills.desc_note")}</p>}
          <Button variant="secondary" size="sm" className="mt-2" onClick={openInSkills}>{t("chat.step.skill_loaded_open")}</Button>
        </div>
      </Disclosure>
    </li>
  );
}

const COMMAND_BOX = "overflow-auto whitespace-pre-wrap break-words rounded-md border border-line-subtle bg-ctl px-2 py-1 font-mono text-12.5 text-fg";

/** One tool call: a plain row, an expandable command with the tail seen so far, or a helper card. */
function StepRow({ step, now }: { step: Step; now: number }) {
  const { helpers } = useContext(HelpersContext);
  const loaded = loadedSkillOf(step);
  if (loaded !== null) return <LoadedSkillRow step={step} name={loaded} />;
  const helper = helperOfStep(helpers, step.id);
  return helper ? <HelperCard step={step} helper={helper} now={now} /> : <PlainStepRow step={step} />;
}

function PlainStepRow({ step }: { step: Step }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const kind = kindOfStep(step);
  const { label, program } = stepText(step, t);
  const diff = step.detail?.added !== undefined || step.detail?.removed !== undefined;
  const content = (
    <>
      <State status={step.status} />
      <Kind kind={kind} />
      {/* A subject can contain any script: `bdi` isolates the label's direction. */}
      <bdi dir="auto" className={`min-w-0 truncate ${step.status === "running" ? "chela-shimmer" : ""}`}>{label}</bdi>
      {program !== undefined && <>{" "}<Badge className="min-w-0"><code className="truncate">{program}</code></Badge></>}
      {diff && (
        <Badge className="font-mono">
          {step.detail?.added !== undefined && <span className="text-ok">{`+${step.detail.added}`}</span>}
          {step.detail?.removed !== undefined && <span className="text-bad">{`−${step.detail.removed}`}</span>}
        </Badge>
      )}
    </>
  );
  const latest = step.output?.at(-1);
  const preview = step.status === "running" && latest ? (
    <p className="ms-9 mb-1 mt-0 truncate font-mono text-12.5 text-muted"><bdi dir="ltr">{latest}</bdi></p>
  ) : null;
  if (!step.command) {
    return <li data-step={step.status} className="list-none"><div className={ROW}>{content}</div>{preview}</li>;
  }
  const caption = t(step.status === "running" ? "chat.step.output_running" : "chat.step.output_ended");
  return (
    <li data-step={step.status} className="list-none">
      <Disclosure variant="row" open={open} onToggle={() => setOpen(!open)} label={content}>
        {/* The command is the model's text: a text node only, left-to-right, wrapped, never markup. */}
        <pre className={`ms-9 mb-1 mt-0.5 max-h-60 ${COMMAND_BOX}`}><bdi dir="ltr">{step.command}</bdi></pre>
        {step.output?.length ? (
          <div className="ms-9 mb-1">
            <p className="text-xs text-muted">{caption}</p>
            <pre className={`mt-1.5 max-h-24 ${COMMAND_BOX}`} tabIndex={0} role="region" aria-label={caption}><bdi dir="ltr">{step.output.join("\n")}</bdi></pre>
          </div>
        ) : null}
      </Disclosure>
      {!open && preview}
    </li>
  );
}

/** The step rows, oldest first, on a quiet rule at the left (the timeline). Not a live region: the words are read when the person reaches them. */
function StepList({ steps, label, now }: { steps: Step[]; label: string; now: number }) {
  return <ul aria-label={label} className="mb-1.5 ms-1.5 flex flex-col gap-0.5 border-s-2 border-line-subtle ps-3">{steps.map((step) => <StepRow key={step.id} step={step} now={now} />)}</ul>;
}

/**
 * What chela is doing in the running turn and what it did in the last one (#467): a text-only status line ("Running a command…", "Waiting for your OK") while no reply text is there,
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
