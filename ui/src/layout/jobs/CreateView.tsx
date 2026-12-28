import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { AT_ONCE, createJobList, HELPERS, jobFolderRefused, MAX_JOB_BYTES, MAX_JOBS, MAX_LIST_BYTES, MAX_NAME, type Helper, type Problem as ProblemCode } from "../../bridge/job-lists";
import { hasNativePicker, notifyLang, pickFolder, PICKER_FAILED, PICKER_WAIT } from "../../bridge/desktop";
import { spoofable } from "../../bridge/management";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { Disclosure } from "../../ui/Disclosure";
import { Field, FieldArea } from "../../ui/Field";
import { IconButton } from "../../ui/IconButton";
import { Icon } from "../../ui/icons";
import { Notice } from "../../ui/Notice";
import { Segmented } from "../../ui/Segmented";
import { Select } from "../../ui/Select";
import { basename } from "../folder";
import { modelLabel, useModelChoice } from "../model-choice";
import { usePickerWait } from "../usePickerWait";
import { Confirm, Problem, ViewPage } from "./frame";
import { EMPTY_DRAFT, useJobLists, type Draft } from "./provider";
import { atOnceLabel, folderLabel, problemText } from "./text";
import { useBlocked } from "./useBlocked";

const bytes = (text: string) => new TextEncoder().encode(text).length;
/** What stops these jobs from being a list, as the host would say it; null when nothing does. */
export function jobsProblem(jobs: readonly string[]): ProblemCode | null {
  if (jobs.length > MAX_JOBS) return "too_many_jobs";
  if (jobs.some((job) => bytes(job) > MAX_JOB_BYTES)) return "job_too_big";
  return jobs.reduce((sum, job) => sum + bytes(job), 0) > MAX_LIST_BYTES ? "list_too_big" : null;
}
const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");

const LABEL = "text-xs text-muted";
const SECTION_TITLE = "m-0 text-base font-bold";

export function CreateView() {
  const { t, i18n } = useTranslation();
  const { draft, recentFolders, go } = useJobLists();
  const blocked = useBlocked();
  const { models, selected } = useModelChoice();
  const [form, setForm] = useState<Draft>(draft.current);
  const change = (next: Partial<Draft>) => setForm((now) => (draft.current = { ...now, ...next }));
  const [job, setJob] = useState("");
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState<ProblemCode | null>(null);
  const [waiting, recheckWait] = usePickerWait();
  // Said as soon as such a folder is chosen; the host checks again at Start.
  const [refusedFolder, setRefusedFolder] = useState<string | null>(null);
  const folderRefused = refusedFolder !== null && refusedFolder === form.folder;
  useEffect(() => {
    const folder = form.folder;
    let current = true;
    if (folder !== null) void jobFolderRefused(folder).then((no) => { if (current && no) setRefusedFolder(folder); });
    return () => { current = false; };
  }, [form.folder]);
  const jobField = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const id = useId();

  const model = form.model !== null && models.some((m) => m.id === form.model) ? form.model : selected?.id ?? null;
  const folders = form.folder === null || recentFolders.includes(form.folder) ? recentFolders : [form.folder, ...recentFolders];
  const native = hasNativePicker();

  const add = (more: readonly string[]) => {
    const jobs = [...form.jobs, ...more];
    const problem = jobsProblem(jobs);
    if (problem !== null) { setError(problemText(problem, t)); return false; }
    setError(null);
    change({ jobs });
    return true;
  };
  const addOne = () => {
    const text = job.trim();
    if (text !== "" && add([text])) setJob("");
    jobField.current?.focus();
  };
  const choose = async () => {
    if (waiting) return;
    const picked = await pickFolder();
    if (!alive.current) return;
    recheckWait();
    if (picked.kind === "picked") { setError(null); change({ folder: picked.path }); }
    else if (picked.kind === "failed") setError(t(PICKER_FAILED));
  };

  const review = (event: FormEvent) => {
    event.preventDefault();
    if (blocked || folderRefused) return;
    // A job still in the add field is part of what the person wrote.
    const last = job.trim();
    if (last !== "" && !add([last])) return;
    if (last !== "") setJob("");
    const missing = form.name.trim() === "" ? "jobs.create.need_name" : form.folder === null ? "jobs.create.need_folder"
      : form.jobs.length === 0 && last === "" ? "jobs.create.need_jobs" : null;
    if (missing) { setError(t(missing)); return; }
    setError(null);
    setRefused(null);
    setConfirming(true);
  };
  const start = async () => {
    const now = draft.current;
    if (now.folder === null) return;
    setStarting(true);
    setRefused(null);
    const reply = await createJobList({
      name: now.name.trim(), folder: now.folder, model, helper: now.helper, atOnce: now.atOnce, jobs: now.jobs, lang: notifyLang(i18n.language),
    });
    if (!("problem" in reply)) {
      draft.current = EMPTY_DRAFT;
      if (alive.current) go({ kind: "detail", id: reply.id });
      return;
    }
    if (!alive.current) return;
    setStarting(false);
    setRefused(reply.problem);
    setConfirming(false);
  };

  return (
    <ViewPage title={t("jobs.create.title")}>
      {blocked && <Notice tone="info">{t(blocked)}</Notice>}
      <form className="flex flex-col gap-[22px]" onSubmit={review} noValidate>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-name`} className={LABEL}>{t("jobs.create.name")}</label>
          <Field id={`${id}-name`} value={form.name} maxLength={MAX_NAME} autoComplete="off" onChange={(event) => change({ name: event.target.value })} />
        </div>
        <div className="grid grid-cols-3 gap-2.5">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-folder`} className={LABEL}>{t("jobs.create.folder")}</label>
            <Select id={`${id}-folder`} wrapperClassName="w-full" value={form.folder ?? ""} aria-invalid={folderRefused || undefined}
              aria-describedby={folderRefused ? `${id}-settings` : undefined} onChange={(event) => change({ folder: event.target.value || null })}>
              <option value="">{t("ctx.choose_short")}</option>
              {folders.map((path, index) => (
                <option key={path} value={path}>{spoofable(basename(path)) ? t("ctx.folder_unshown_n", { number: index + 1 }) : folderLabel(path, t)}</option>
              ))}
            </Select>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-helper`} className={LABEL}>{t("jobs.create.helper")}</label>
            <Select id={`${id}-helper`} wrapperClassName="w-full" value={form.helper} aria-describedby={form.helper === "explore" ? `${id}-explore` : undefined}
              onChange={(event) => change({ helper: event.target.value as Helper })}>
              {HELPERS.map((helper) => <option key={helper} value={helper}>{t(`jobs.create.helper_${helper}`)}</option>)}
            </Select>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-model`} className={LABEL}>{t("jobs.create.model")}</label>
            <Select id={`${id}-model`} wrapperClassName="w-full" value={model ?? ""} disabled={models.length === 0} onChange={(event) => change({ model: event.target.value })}>
              {models.length === 0 && <option value="">{t("jobs.create.model_default")}</option>}
              {models.map((m) => <option key={m.id} value={m.id}>{modelLabel(m.id)}</option>)}
            </Select>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {form.folder !== null && !spoofable(form.folder) && <span className="min-w-0 truncate font-mono text-xs text-muted"><bdi dir="ltr">{form.folder}</bdi></span>}
          {native ? (
            <>
              <Button variant="secondary" size="sm" disabled={waiting} onClick={() => void choose()}>{t("ctx.choose")}</Button>
              {waiting && <span role="status" className="text-xs text-muted">{t(PICKER_WAIT)}</span>}
            </>
          ) : (
            <div className="flex w-full gap-1.5">
              <Field size="sm" className="min-w-0 flex-1" aria-label={t("newtask.type")} placeholder={t("newtask.type")} value={typed} dir="ltr" autoComplete="off" spellCheck={false}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  if (typed.trim() !== "") { change({ folder: typed.trim() }); setTyped(""); }
                }} />
              <Button variant="secondary" size="sm" onClick={() => { if (typed.trim() !== "") { change({ folder: typed.trim() }); setTyped(""); } }}>{t("ctx.use_path")}</Button>
            </div>
          )}
        </div>
        {folderRefused && <div id={`${id}-settings`}><Problem>{problemText("folder_settings", t)}</Problem></div>}
        {form.helper === "explore" && <p id={`${id}-explore`} className="m-0 text-13 text-muted">{t("jobs.create.explore_note")}</p>}

        <div className="flex flex-col gap-2">
          <h2 className={SECTION_TITLE}>{t("jobs.create.jobs")}</h2>
          <Card as="ol" variant="list" className="m-0 list-none">
            {form.jobs.map((text, index) => (
              <li key={index} className="flex items-center gap-3 px-3.5 py-2">
                <span aria-hidden="true" className="w-6 shrink-0 text-13 text-muted">{index + 1}</span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap text-14 [overflow-wrap:anywhere]">{text}</span>
                <IconButton aria-label={t("jobs.create.remove", { n: index + 1 })}
                  onClick={() => { change({ jobs: form.jobs.filter((_, at) => at !== index) }); jobField.current?.focus(); }}>
                  <Icon name="x" size={14} />
                </IconButton>
              </li>
            ))}
            <li className="flex items-center gap-3 px-3.5 py-2.5">
              <span aria-hidden="true" className="w-6 shrink-0 text-13 text-muted">{form.jobs.length + 1}</span>
              <Field ref={jobField} className="min-w-0 flex-1" aria-label={t("jobs.create.add_ph")} placeholder={t("jobs.create.add_ph")} value={job} autoComplete="off"
                onChange={(event) => setJob(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  addOne();
                }} />
              <Button variant="secondary" onClick={addOne}>{t("jobs.create.add")}</Button>
            </li>
          </Card>
          <p role="status" className="sr-only">{t("jobs.create.total", { n: form.jobs.length })}</p>
          <Disclosure variant="row" label={t("jobs.create.paste")} open={pasting} onToggle={() => setPasting(!pasting)}>
            <div className="flex flex-col items-start gap-1.5 pt-1.5">
              <label htmlFor={`${id}-paste`} className={LABEL}>{t("jobs.create.paste_hint")}</label>
              <FieldArea id={`${id}-paste`} rows={5} className="w-full" value={pasted} onChange={(event) => setPasted(event.target.value)} />
              <Button variant="secondary" size="sm" onClick={() => { if (add(lines(pasted))) setPasted(""); }}>{t("jobs.create.paste_add")}</Button>
            </div>
          </Disclosure>
        </div>

        <div className="flex flex-col items-start gap-2">
          <h2 id={`${id}-atonce`} className={SECTION_TITLE}>{t("jobs.create.atonce")}</h2>
          <Segmented kind="radio" name={`${id}-atonce-choice`} aria-labelledby={`${id}-atonce`} value={String(form.atOnce)}
            options={AT_ONCE.map((n) => ({ value: String(n), label: atOnceLabel(n, t) }))}
            onChange={(value) => change({ atOnce: Number(value) as Draft["atOnce"] })} />
          {form.atOnce > 1 && <Notice tone="warn" role="status">{t("jobs.create.warn")}</Notice>}
        </div>

        {error && <Problem>{error}</Problem>}
        {refused && <Problem>{problemText(refused, t)}</Problem>}
        <div className="flex items-center gap-3">
          <p className="m-0 min-w-0 flex-1 text-13 text-muted">{t("jobs.create.fixed")}</p>
          <Button type="submit" variant="primary" className="shrink-0" aria-disabled={blocked !== null || folderRefused || undefined}
            aria-describedby={folderRefused ? `${id}-settings` : undefined}>{t("jobs.create.review")}</Button>
        </div>
      </form>
      {confirming && form.folder !== null && (
        <Confirm title={t("jobs.confirm.title")} keep={t("jobs.confirm.back")} yes={t(starting ? "jobs.run.starting" : "jobs.confirm.start")} tone="primary"
          busy={starting} onKeep={() => setConfirming(false)} onYes={() => void start()}>
          <div className="flex flex-col">
            <strong className="[overflow-wrap:anywhere]"><bdi>{form.name.trim()}</bdi></strong>
            <span className="text-13 text-muted">
              <bdi dir="ltr">{folderLabel(form.folder, t)}</bdi> · {t("jobs.confirm.summary", { n: form.jobs.length, atonce: atOnceLabel(form.atOnce, t) })}
              {model !== null && <> · <bdi dir="ltr">{modelLabel(model)}</bdi></>}
            </span>
          </div>
          <Card pad="sm" className="flex flex-col gap-1">
            <h3 className="m-0 text-14 font-bold">{t("jobs.confirm.may")}</h3>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {/* For every helper: a person's own agent file can give web tools to either one. */}
              {([["✓", "jobs.confirm.files"], ["✓", "jobs.confirm.web"], ["✕", "jobs.confirm.nocmd"]] as const).map(([glyph, key]) => (
                <li key={key} className="flex gap-2"><span aria-hidden="true">{glyph}</span><span>{t(key)}</span></li>
              ))}
            </ul>
          </Card>
          <Notice tone="warn">{t("jobs.confirm.usage", { n: form.jobs.length })}</Notice>
        </Confirm>
      )}
    </ViewPage>
  );
}
