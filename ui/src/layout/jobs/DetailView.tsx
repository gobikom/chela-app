import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cancelJob, continueJobList, denyJob, dropJobList, jobAnswer, jobListDetail, removeJobList, stopJobList,
  type Detail, type Failed, type Job, type Problem as ProblemCode, type Shortened,
} from "../../bridge/job-lists";
import { notifyLang } from "../../bridge/desktop";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { Disclosure } from "../../ui/Disclosure";
import { Notice } from "../../ui/Notice";
import { Progress } from "../../ui/Progress";
import { modelLabel } from "../model-choice";
import { Confirm, Problem, ViewPage } from "./frame";
import { useJobLists } from "./provider";
import { atOnceLabel, cancellable, count, folderLabel, priceText, problemText, reasonText, STATUS, statusLabel } from "./text";
import { usePolled } from "./usePolled";
import { useBlocked } from "./useBlocked";

/** Whether anything can still change without the person: chela is running it (started here or before), or is about to stop. */
const moving = (list: Detail) => list.state === "running" || list.checking || list.runProblem === "busy_elsewhere"
  || list.driver !== "none" || list.jobs.some((job) => job.status === "cancelling");

type Ask = { kind: "stop" } | { kind: "drop" } | { kind: "remove" } | { kind: "anyway" } | { kind: "cancel"; n: number };

function Answer({ id, n }: { id: string; n: number }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<{ text: string; shortened: Shortened | null } | Failed | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const toggle = () => {
    setOpen(!open);
    // Asked on open, and again after a failure.
    if (!open && (answer === null || "problem" in answer)) {
      setAnswer(null);
      void jobAnswer(id, n).then((reply) => { if (alive.current) setAnswer(reply); });
    }
  };
  return (
    <Disclosure variant="row" label={t("jobs.job.answer")} open={open} onToggle={toggle}>
      <p role="status" className="m-0 max-h-64 overflow-y-auto whitespace-pre-wrap px-1 py-1 text-13 text-text2 [overflow-wrap:anywhere]" tabIndex={0}>
        {answer === null ? t("jobs.loading") : "problem" in answer ? problemText(answer.problem, t) : answer.text === "" ? t("jobs.job.no_answer") : answer.text}
      </p>
      {answer !== null && !("problem" in answer) && answer.shortened && (
        <p className="m-0 px-1 pb-1 text-13 text-muted">{t(`jobs.job.shortened_${answer.shortened}`)}</p>
      )}
    </Disclosure>
  );
}

export function DetailView({ id }: { id: string }) {
  const { t, i18n } = useTranslation();
  const { go, draft, refresh, seenRefusals } = useJobLists();
  const blocked = useBlocked();
  const { value: list, problem, read, reload } = usePolled(() => jobListDetail(id), moving);
  const lastRead = useRef(read);
  lastRead.current = read;
  const [ask, setAsk] = useState<Ask | null>(null);
  const [acting, setActing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState<ProblemCode | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // chela's own refusal can only be checked again by trying. Once the person has left the list it is not held against
  // them: Continue is offered again, and chela refuses again if nothing changed. The app's own check is made at every read.
  const [forgiven, setForgiven] = useState(() => seenRefusals.current.has(id));
  const chelaRefused = list?.runProblem === "folder_settings";
  const chelaShown = useRef(false);
  useEffect(() => { chelaShown.current = chelaRefused; }, [chelaRefused]);
  useEffect(() => {
    const seen = seenRefusals.current;
    return () => { if (chelaShown.current) seen.add(id); };
  }, [id, seenRefusals]);
  const cantContinue = list !== null && !(list.state === "finished" && list.driver === "none")
    && (list.folderRefused || refused === "folder_settings" || (chelaRefused && !forgiven && !starting));
  // The button pressed goes away with the refusal (or earlier, as the run starts): focus moves to why, unless it is
  // already somewhere else.
  const why = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (!cantContinue || !pressed.current) return;
    pressed.current = false;
    if (document.activeElement === null || document.activeElement === document.body) why.current?.focus();
  }, [cantContinue]);
  const goOn = () => {
    if (acting) return;
    pressed.current = true;
    setForgiven(false);
    seenRefusals.current.delete(id);
    setStarting(true);
    void act(() => continueJobList(id, notifyLang(i18n.language)));
  };
  // Continue is on its way until chela has answered and the list has been read again, whatever that read says: a run that
  // ended at once is a stopped list again.
  const readBefore = useRef<unknown>(null);
  useEffect(() => {
    if (starting && !acting && read !== readBefore.current) setStarting(false);
  }, [starting, acting, read]);

  /** One action at a time; the list is read again after it, whatever it said. */
  const act = async (action: () => Promise<Failed | null>, then?: () => void) => {
    if (acting) return;
    setActing(true);
    setRefused(null);
    const failure = await action();
    if (!alive.current) return;
    setActing(false);
    setAsk(null);
    readBefore.current = lastRead.current;
    if (failure) {
      setStarting(false);
      setRefused(failure.problem);
      // The one refusal with a way past it: asked as a second question.
      if (failure.problem === "not_confirmed") setAsk({ kind: "anyway" });
    }
    else if (then) { then(); return; }
    reload();
  };

  const remove = (anyway: boolean) => void act(() => removeJobList(id, anyway), () => {
    refresh(); // without chela, the last list takes the sidebar item with it
    go({ kind: "lists" });
  });

  if (list === null) {
    return (
      <ViewPage title={t("jobs.nav.lists")}>
        {problem ? (
          <>
            <Problem>{problemText(problem, t)}</Problem>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={reload}>{t("status.retry")}</Button>
              <Button variant="danger" onClick={() => setAsk({ kind: "remove" })}>{t("jobs.remove.button")}</Button>
            </div>
            {refused && <Problem>{problemText(refused, t)}</Problem>}
          </>
        ) : <p role="status" className="m-0 text-13 text-muted">{t("jobs.loading")}</p>}
        {ask && <Question key={ask.kind} ask={ask} busy={acting} unfinished onKeep={() => setAsk(null)}
          onYes={() => remove(ask.kind === "anyway")} />}
      </ViewPage>
    );
  }

  const done = count(list.jobs, "done");
  const total = list.jobs.length;
  const bad = count(list.jobs, "failed", "stuck");
  const cancelled = count(list.jobs, "cancelled");
  const waiting = count(list.jobs, "waiting");
  const interrupted = count(list.jobs, "interrupted") > 0;
  const finished = list.state === "finished" && list.driver === "none";
  // Without chela's report a finished list has no counts to show: zeros would read as a result.
  const counted = count(list.jobs, "unknown") === 0;
  const doneTitle = counted ? t("jobs.done.title", { d: done, f: bad }) : t("jobs.lists.finished");
  const stopped = list.driver === "none" && (list.state === "stopped" || list.state === "waiting");
  const startingUp = starting && (stopped || list.state === "elsewhere");
  const progress = t("jobs.run.progress", { n: done, m: total });
  // A list's folder can't be changed, so a refused Continue has its own words, whether the app or chela refused.
  // The last run's problem is old news while a new one starts.
  const runProblem = startingUp ? null : cantContinue ? "folder_settings" : list.runProblem === "folder_settings" ? null : list.runProblem;
  const retry = list.jobs.filter((job) => job.status === "failed" || job.status === "stuck" || job.status === "cancelled");
  const intro = [folderLabel(list.folder, t), finished ? t("jobs.lists.finished") : progress, atOnceLabel(list.atOnce, t), modelLabel(list.model)].join(" · ");
  const anew = () => {
    draft.current = { name: list.name, folder: list.folder, helper: list.helper, model: list.model, jobs: retry.map((job) => job.text), atOnce: 1 };
    go({ kind: "create" });
  };
  const action = list.driver === "starting" || list.driver === "running"
    ? <Button variant="danger" className="shrink-0" onClick={() => setAsk({ kind: "stop" })}>{t("jobs.run.stop")}</Button>
    : finished && !blocked
      ? <Button variant="primary" className="shrink-0" onClick={() => go({ kind: "create" })}>{t("jobs.lists.new")}</Button>
      : undefined;

  const answer = () => {
    const yes = ask!;
    if (yes.kind === "stop") void act(() => stopJobList(id));
    else if (yes.kind === "drop") void act(() => dropJobList(id));
    else if (yes.kind === "remove" || yes.kind === "anyway") remove(yes.kind === "anyway");
    else void act(() => cancelJob(id, yes.n));
  };

  const row = (job: Job) => (
    <li key={job.n} data-job={job.status} className="flex items-start gap-3 px-3.5 py-3">
      <span aria-hidden="true" className="w-6 shrink-0 text-13 text-muted">{job.n}</span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <span id={`job-${job.n}`} className="whitespace-pre-wrap text-14 [overflow-wrap:anywhere]">{job.text}</span>
        <Badge tone={STATUS[job.status].tone}><span aria-hidden="true">{STATUS[job.status].glyph}</span>{statusLabel(job.status, t)}</Badge>
        {job.reason && job.status !== "done" && <span className="text-13 text-muted">{reasonText(job.reason, t)}</span>}
        {job.status === "done" && <div className="w-full"><Answer id={id} n={job.n} /></div>}
      </div>
      <div className="flex shrink-0 flex-wrap justify-end gap-1">
        {job.status === "waiting" && (
          <Button variant="danger" size="sm" aria-describedby={`job-${job.n}`} aria-disabled={acting || undefined}
            onClick={() => void act(() => denyJob(id, job.n))}>{t("jobs.ok.deny")}</Button>
        )}
        {cancellable(job) && list.driver !== "starting" && list.driver !== "stopping" && (
          <Button variant="ghost" size="sm" aria-describedby={`job-${job.n}`} onClick={() => setAsk({ kind: "cancel", n: job.n })}>{t("jobs.job.cancel")}</Button>
        )}
      </div>
    </li>
  );

  return (
    <ViewPage title={list.name} intro={intro} action={action}>
      {/* What a screen reader hears as the list moves on; the visible words are above. */}
      <p role="status" className="sr-only">{finished ? doneTitle : progress}</p>
      {!finished && <Progress value={done} max={total} label={list.name} valueText={progress} className="-mt-2" />}
      {blocked && <Notice tone="info">{t(blocked)}</Notice>}
      {problem && <Problem>{problemText(problem, t)}</Problem>}
      {refused && refused !== "folder_settings" && <Problem>{problemText(refused, t)}</Problem>}
      {runProblem && (
        <div ref={why} tabIndex={-1} className="rounded-card">
          <Problem>{t(`jobs.run.${runProblem}`)}</Problem>
        </div>
      )}
      {(startingUp || list.driver === "starting" || list.driver === "stopping") && (
        <p role="status" className="m-0 text-13 text-muted">{t(list.driver === "stopping" ? "jobs.run.stopping" : "jobs.run.starting")}</p>
      )}
      {waiting > 0 && (
        <Notice tone="warn" role="status">
          <span>{t(waiting === 1 ? "jobs.ok.banner_one" : "jobs.ok.banner_many", { n: waiting })}</span>
          <span>{t("jobs.ok.no_allow")}</span>
        </Notice>
      )}
      {stopped && !startingUp && (
        <Notice tone="info" title={t(list.stopCause === "closed" ? "jobs.re.title" : list.stopCause === "stopped" ? "jobs.re.title_stopped" : "jobs.re.title_ended")}>
          {!cantContinue && <span>{t(interrupted ? "jobs.re.body" : "jobs.re.body_rest")}</span>}
          <div className="mt-1 flex flex-wrap gap-2">
            {!blocked && !cantContinue && (
              <Button variant="primary" aria-disabled={acting || undefined} onClick={goOn}>
                {t("jobs.re.continue")}
              </Button>
            )}
            <Button variant="secondary" onClick={() => setAsk({ kind: "drop" })}>{t("jobs.re.drop")}</Button>
          </div>
        </Notice>
      )}
      {list.state === "elsewhere" && !startingUp && (
        <Notice tone="info" title={t("jobs.else.title")}>
          <span>{t(list.checking ? "jobs.else.body" : "jobs.else.stale")}</span>
          {/* No longer checked: Continue is offered, and says so if chela is still at it. */}
          {!list.checking && counted && !blocked && !cantContinue && (
            <Button variant="primary" className="mt-1 self-start" aria-disabled={acting || undefined} onClick={goOn}>{t("jobs.re.continue")}</Button>
          )}
          <Button variant="secondary" className="mt-1 self-start" onClick={() => setAsk({ kind: "drop" })}>{t("jobs.re.drop")}</Button>
        </Notice>
      )}
      {list.state === "unknown" && list.driver === "none" && runProblem === null && refused !== "start_failed" && (
        <Notice tone="info" title={t("jobs.lists.unknown")}>
          <Button variant="secondary" className="mt-1 self-start" onClick={reload}>{t("status.retry")}</Button>
        </Notice>
      )}
      {finished && (
        <Notice tone="info" title={doneTitle}>
          {cancelled > 0 && <span>{t("jobs.done.cancelled", { n: cancelled })}</span>}
          <span>{t("jobs.done.check")}</span>
        </Notice>
      )}
      <Card as="ol" variant="list" className="m-0 list-none">{list.jobs.map(row)}</Card>
      {list.cutShort && <p className="m-0 text-13 text-muted">{t("jobs.fail.partial")}</p>}
      {finished && retry.length > 0 && !blocked && (
        <Button variant="secondary" className="self-start" onClick={anew}>{t("jobs.fail.newlist")}</Button>
      )}
      {finished && counted && (
        <Card className="flex flex-col gap-1">
          <h2 className="m-0 text-14 font-bold">{t("jobs.done.usage")}</h2>
          <dl className="m-0 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-13">
            <dt className="text-muted">{t("jobs.done.tokens")}</dt>
            <dd className="m-0 text-end">{list.tokens.toLocaleString(i18n.language)}</dd>
            <dt className="text-muted">{t("jobs.done.cost")}</dt>
            <dd className="m-0 text-end">{priceText(list.usd, list.usdPartial, t)}</dd>
          </dl>
        </Card>
      )}
      {(list.driver === "starting" || list.driver === "running") && <p className="m-0 text-13 text-muted">{t("jobs.run.keep")}</p>}
      {list.driver === "none" && (
        <Button variant="danger" className="self-start" onClick={() => setAsk({ kind: "remove" })}>{t("jobs.remove.button")}</Button>
      )}
      {/* Keyed: a new question starts with focus on the way out, not on the button just pressed. */}
      {ask && <Question key={ask.kind} ask={ask} busy={acting} unfinished={!finished} onKeep={() => setAsk(null)} onYes={answer} />}
    </ViewPage>
  );
}

function Question({ ask, busy, unfinished = false, onKeep, onYes }: { ask: Ask; busy: boolean; unfinished?: boolean; onKeep: () => void; onYes: () => void }) {
  const { t } = useTranslation();
  const words = {
    stop: { title: "jobs.stop.title", body: ["jobs.stop.now", "jobs.stop.rest"], keep: "jobs.stop.keep", yes: "jobs.stop.confirm" },
    cancel: { title: "jobs.cancel.title", body: ["jobs.cancel.body"], keep: "jobs.cancel.keep", yes: "jobs.job.cancel" },
    drop: { title: "jobs.drop.title", body: ["jobs.drop.body"], keep: "jobs.drop.keep", yes: "jobs.re.drop" },
    remove: { title: "jobs.remove.title", body: unfinished ? ["jobs.remove.cancels", "jobs.remove.body"] : ["jobs.remove.body"], keep: "jobs.remove.keep", yes: "jobs.remove.button" },
    anyway: { title: "jobs.remove.title", body: ["jobs.remove.anyway_body"], keep: "jobs.remove.keep", yes: "jobs.remove.anyway" },
  }[ask.kind];
  return (
    <Confirm title={t(words.title)} keep={t(words.keep)} yes={t(words.yes)} busy={busy} onKeep={onKeep} onYes={onYes}>
      {words.body.map((key) => <p key={key} className="m-0">{t(key)}</p>)}
    </Confirm>
  );
}
