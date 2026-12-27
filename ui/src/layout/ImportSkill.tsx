import { useCallback, useEffect, useId, useReducer, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { canImportSkills, importSkill, pickSkill, type PickKind } from "../bridge/skills-import";
import { canSwitchSkills, type SkillListing } from "../bridge/skills-switch";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Field } from "../ui/Field";
import { Icon } from "../ui/icons";
import { Notice } from "../ui/Notice";
import { RowButton } from "../ui/RowButton";
import { PopoverPanel } from "./PopoverPanel";
import { ERRORS, isBusy, isSkillFile, nameProblem, replaceable, sheetReducer, type Sheet, type SheetEvent } from "./import-skill-state";

/**
 * "Import skill…" (#225, design option A): header button, folder / file choice, the native dialog (in the desktop), a confirm sheet, then
 * the result on the page. The copy goes into the task's folder only and there is no remove, so no undo is offered. Rule #21: the name and the
 * chosen item are only drawn as `<bdi dir="ltr">` tokens or an input value.
 */

/** What was imported: the notice on the page and the highlighted row. */
export type Imported = { name: string; files: number; kind: "ok" | "replaced" | "off" | "replaced_off" };
/** An import that ended after the task's folder had changed: said without naming anything. */
type Elsewhere = "added" | "unfinished" | null;
/** How an import ended while no Skills screen was up: kept here, above the screen, and said once by the next one. */
export const useEndedImport = create<{ ended: Elsewhere }>()(() => ({ ended: null }));
/** Why the dialog could not be used, before there is a sheet. */
type PickProblem = "failed" | "wait" | null;

export function useImportSkill(folder: string | null, enabled: boolean, onImported: () => void, reserved: readonly string[] = []) {
  const [supported, setSupported] = useState(false);
  const [menu, setMenu] = useState(false);
  const [sheet, dispatch] = useReducer(sheetReducer, null);
  const [result, setResult] = useState<Imported | null>(null);
  const [problem, setProblem] = useState<PickProblem>(null);
  const [ended, setEnded] = useState<Elsewhere>(null);
  const [elsewhere, setElsewhere] = useState<Elsewhere>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const picking = useRef(false);
  const current = useRef(folder);
  current.current = folder;
  const builtins = useRef(reserved);
  builtins.current = reserved;
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!enabled || !canSwitchSkills()) return;
    let mine = true;
    void canImportSkills().then((can) => { if (mine) setSupported(can); });
    return () => { mine = false; };
  }, [enabled]);
  // Another task's folder: what was said about the last one goes. A sheet that is not importing closes with it.
  // A folder that only now became known is not another one: what was kept for this screen may already be on it.
  const shown = useRef(folder);
  useEffect(() => {
    const was = shown.current;
    shown.current = folder;
    if (was === null || was === folder) return;
    setResult(null); setProblem(null); setEnded(null); setElsewhere(null); setMenu(false); dispatch({ type: "close" });
  }, [folder]);

  const choose = useCallback(async (kind: PickKind) => {
    const at = current.current;
    if (at === null || picking.current) return;
    picking.current = true;
    setMenu(false);
    setProblem(null);
    const picked = await pickSkill(kind);
    picking.current = false;
    if (!alive.current || current.current !== at) return;
    if (picked.kind === "picked") dispatch({ type: "picked", folder: at, kind, pick: picked.pick, label: picked.label, parent: picked.parent, reserved: builtins.current });
    else if (picked.kind !== "cancelled") setProblem(picked.kind);
  }, []);

  // One run per time the sheet becomes busy.
  const running = useRef(false);
  useEffect(() => {
    if (sheet === null || !isBusy(sheet) || running.current) return;
    running.current = true;
    const { folder: at, pick, name, view } = sheet;
    void importSkill(at, pick, name, view === "replacing").then((outcome) => {
      running.current = false;
      const how = outcome.kind === "imported" ? "added" : "unfinished";
      // The screen is gone (another section was opened meanwhile): the next one says how it ended.
      if (!alive.current) { useEndedImport.setState({ ended: how }); return; }
      // The task's folder changed meanwhile: the answer is not about the folder on the screen, so only how it ended is said.
      if (current.current !== at) { dispatch({ type: "done" }); setEnded(how); return; }
      if (outcome.kind !== "imported") {
        // The list may be out of date (it decides whether Replace is offered; a run that did not finish may still have copied): read it again.
        if (outcome.kind === "failed" || outcome.code === "exists") onImported();
        dispatch({ type: "result", result: outcome });
        return;
      }
      dispatch({ type: "done" });
      setResult({ name, files: outcome.files, kind: outcome.enabled ? (outcome.replaced ? "replaced" : "ok") : outcome.replaced ? "replaced_off" : "off" });
      onImported();
    });
  }, [sheet, onImported]);

  // A dialog that did not open was said in the sheet: it goes with the sheet, or once the sheet starts importing.
  const phase = sheet === null ? "none" : isBusy(sheet) ? "busy" : "open";
  useEffect(() => { if (phase !== "open") setProblem(null); }, [phase]);

  // Taken only once it can be drawn, and only once.
  const kept = useEndedImport((state) => state.ended);
  useEffect(() => {
    if (kept === null || !supported || !enabled) return;
    useEndedImport.setState({ ended: null });
    setEnded(kept);
    // This screen may have read the list before the import ended.
    onImported();
  }, [kept, supported, enabled, onImported]);

  // Said only once the dialog is gone and the page is no longer inert, so the live region is heard. It takes no focus.
  useEffect(() => {
    if (ended === null || sheet !== null) return;
    setElsewhere(ended);
    setEnded(null);
  }, [ended, sheet]);

  // Below the shell's smallest width (zoom) the window can be left scrolled sideways towards the button: show the sidebar and the notice again.
  const reveal = useCallback(() => {
    notice.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    for (let el: HTMLElement | null = notice.current; el; el = el.parentElement) el.scrollLeft = 0;
  }, []);

  // "Ended elsewhere" takes no focus, but it must still be on screen.
  useEffect(() => {
    if (elsewhere !== null) reveal();
  }, [elsewhere, reveal]);

  // The result takes focus and is brought into view (the dialog has just handed focus back to the button, so this runs after it). The new
  // row stays highlighted below. Once per result: coming back from a skill's details does not take focus again.
  useEffect(() => {
    if (result === null) return;
    notice.current?.focus({ preventScroll: true });
    reveal();
  }, [result, reveal]);

  const clearResult = useCallback(() => setResult(null), []);
  // What the sheet said goes in the same render as the sheet, or it would show on the page for a moment.
  const send = useCallback((event: SheetEvent) => {
    if (event.type === "close") setProblem(null);
    dispatch(event);
  }, []);

  return {
    supported: supported && enabled, folder, menu, setMenu, sheet, dispatch: send, result, elsewhere, problem, trigger, notice, choose,
    open: () => { setResult(null); setElsewhere(null); setProblem(null); setMenu((now) => !now); },
    dismiss: () => { setResult(null); setElsewhere(null); trigger.current?.focus(); },
    clearResult,
  };
}
export type ImportSkill = ReturnType<typeof useImportSkill>;

/** The header button and its two choices. Without a task folder it stays, disabled, with the reason as text. */
export function ImportSkillButton({ imp }: { imp: ImportSkill }) {
  const { t } = useTranslation();
  const why = useId();
  const off = imp.folder === null;
  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <Button ref={imp.trigger} variant="secondary" data-skill-import aria-haspopup="dialog" aria-expanded={imp.menu}
        aria-disabled={off || undefined} aria-describedby={off ? why : undefined} onClick={(event) => {
          // The second click of a double click would close what the first one opened.
          if (!off && event.detail <= 1) imp.open();
        }}>
        <Icon name="import" size={14} />{t("skills.imp.btn")}
      </Button>
      {off && <p id={why} className="m-0 max-w-64 text-end text-13 text-muted">{t("skills.imp.btn_why")}</p>}
      {imp.menu && !off && (
        <PopoverPanel anchor={imp.trigger.current} label={t("skills.imp.pick_title")} width={280} onClose={() => imp.setMenu(false)}>
          <p className="m-0 px-2.5 pb-1.5 pt-1 text-xs text-muted">{t("skills.imp.pick_title")}</p>
          {(["folder", "file"] as const).map((kind) => (
            <RowButton key={kind} data-pick={kind} className="rounded-lg"
              onClick={() => { imp.trigger.current?.focus(); void imp.choose(kind); }}>
              <span className="flex min-w-0 flex-1 items-start gap-2.5">
                <span className="mt-0.5"><Icon name={kind === "folder" ? "folder" : "doc"} /></span>
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm font-semibold">{t(`skills.imp.pick_${kind}`)}</span>
                  <span className="text-xs text-muted">{t(`skills.imp.pick_${kind}_hint`)}</span>
                </span>
              </span>
            </RowButton>
          ))}
        </PopoverPanel>
      )}
    </div>
  );
}

/** A dialog that could not be opened: in the sheet while one is up (the page behind it is inert), else on the page. */
function PickNotice({ problem, className }: { problem: PickProblem; className?: string }) {
  const { t } = useTranslation();
  if (problem === null) return null;
  return (
    <Notice tone="warn" role="alert" className={className}>
      <span>{t(problem === "wait" ? "skills.imp.wait" : "skills.imp.e_failed")}</span>
    </Notice>
  );
}

/** The result on the page (an always-mounted live region) and a dialog that could not be opened. */
export function ImportSkillNotice({ imp, onSwitch }: { imp: ImportSkill; onSwitch: (name: string) => void }) {
  const { t } = useTranslation();
  const done = imp.result;
  const title = done && { ok: "done", replaced: "done_rep", off: "done_off", replaced_off: "done_rep_off" }[done.kind];
  const off = done?.kind === "off" || done?.kind === "replaced_off";
  return (
    <>
      <div ref={imp.notice} role="status" tabIndex={-1} data-import-status className={done || imp.elsewhere ? "mt-3 max-w-[calc(100vw-19rem)] rounded-xl" : undefined}>
        {done && (
          <Notice tone={off ? "warn" : "ok"} icon={off ? "info" : "check"}>
            <span>
              <span className="font-semibold">{t(`skills.imp.${title}`)}</span> · <bdi dir="ltr" className="font-mono">{done.name}</bdi>
            </span>
            <span>{t(`skills.imp.${title}_note`)}</span>
            <span className="mt-1 flex flex-wrap gap-2">
              {off && <Button size="sm" variant="secondary" onClick={() => onSwitch(done.name)}>{t("skills.imp.goto_switch")}</Button>}
              <Button size="sm" variant="ghost" onClick={imp.dismiss}>{t("skills.imp.dismiss")}</Button>
            </span>
          </Notice>
        )}
        {imp.elsewhere && (
          <Notice tone={imp.elsewhere === "added" ? "info" : "warn"} data-import-elsewhere={imp.elsewhere}>
            <span>{t(`skills.imp.moved_${imp.elsewhere}`)}</span>
            <span className="mt-1 flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={imp.dismiss}>{t("skills.imp.dismiss")}</Button>
            </span>
          </Notice>
        )}
      </div>
      {imp.sheet === null && <PickNotice problem={imp.problem} className="mt-3" />}
    </>
  );
}

export function ImportSkillSheet({ imp, listing }: { imp: ImportSkill; listing: SkillListing | null }) {
  const { sheet } = imp;
  if (sheet === null) return null;
  return <SheetDialog imp={imp} sheet={sheet} listing={listing} />;
}

function SheetDialog({ imp, sheet, listing }: { imp: ImportSkill; sheet: Sheet; listing: SkillListing | null }) {
  const { t } = useTranslation();
  const title = useId();
  const busy = isBusy(sheet);
  const send = (event: SheetEvent) => imp.dispatch(event);
  const close = () => send({ type: "close" });
  const escape = () => (sheet.view === "confirm" ? send({ type: "keep" }) : close());
  const body = useRef<HTMLDivElement>(null);
  // Each step puts focus on its safe control; while importing it stays on the button that started it.
  useEffect(() => {
    const el = body.current?.querySelector<HTMLElement>("[data-step-focus]");
    el?.focus();
    if (el instanceof HTMLInputElement) el.select();
  }, [sheet.view, sheet.pick]);
  return (
    <Dialog labelledBy={title} opener={imp.trigger.current} onClose={close} onEscape={escape}>
      <div ref={body} data-import-sheet={sheet.view} aria-busy={busy || undefined} className="flex flex-col gap-3 px-5 py-5">
        <h2 id={title} className="m-0 text-lg font-bold">{t(sheet.view === "confirm" || sheet.view === "replacing" ? "skills.imp.rep_t" : "skills.imp.sheet_title")}</h2>
        <p className="sr-only" role="status">{busy ? t("skills.imp.importing") : ""}</p>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-xs text-muted">{t("skills.imp.chosen")}</span>
          <Badge><Icon name={sheet.kind === "folder" ? "folder" : "doc"} size={12} />{t(`skills.imp.kind_${sheet.kind}`)}</Badge>
          <bdi dir="ltr" className="min-w-0 break-all font-mono text-xs">{sheet.label}</bdi>
        </div>
        <PickNotice problem={imp.problem} />
        <SheetBody imp={imp} sheet={sheet} listing={listing} />
      </div>
    </Dialog>
  );
}

const ACTIONS = "mt-1 flex flex-wrap justify-end gap-2";

/** The folder's last part, drawn as a token only. */
const folderName = (folder: string): string => folder.split(/[/\\]/).filter(Boolean).pop() ?? folder;

function Working() {
  const { t } = useTranslation();
  return <><span aria-hidden="true" className="inline-block size-3 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" />{t("skills.imp.importing")}</>;
}

function SheetBody({ imp, sheet, listing }: { imp: ImportSkill; sheet: Sheet; listing: SkillListing | null }) {
  const { t } = useTranslation();
  const id = useId();
  const send = (event: SheetEvent) => imp.dispatch(event);
  const busy = isBusy(sheet);
  const cancel = (
    <Button variant="ghost" aria-disabled={busy || undefined} onClick={() => send({ type: "close" })}>{t("skills.imp.cancel")}</Button>
  );
  const chosenName = <p className="m-0 text-13">{t("skills.imp.name_label")}: <bdi dir="ltr" className="break-all font-mono">{sheet.name}</bdi></p>;

  if (sheet.view === "exists") {
    const canReplace = !sheet.replaceRefused && replaceable(listing, sheet.name);
    return (
      <>
        <Notice tone="warn" role="alert" title={t("skills.imp.exists_t")}><span>{t(canReplace ? "skills.imp.exists_b" : "skills.imp.exists_b_other")}</span></Notice>
        {chosenName}
        <div className={ACTIONS}>
          {cancel}
          <Button variant="secondary" data-step-focus="" onClick={() => send({ type: "other_name" })}>{t("skills.imp.other_name")}</Button>
          {canReplace && <Button variant="danger" onClick={() => send({ type: "ask_replace" })}><Icon name="alert" size={14} />{t("skills.imp.replace")}</Button>}
        </div>
      </>
    );
  }
  if (sheet.view === "confirm" || sheet.view === "replacing") {
    return (
      <>
        {chosenName}
        <Notice tone="warn" role="alert"><span>{t("skills.imp.rep_b")}</span></Notice>
        <div className={ACTIONS}>
          <Button variant="secondary" data-step-focus={busy ? undefined : ""} aria-disabled={busy || undefined}
            onClick={() => send({ type: "keep" })}>{t("skills.imp.rep_keep")}</Button>
          <Button variant="danger" data-step-focus={busy ? "" : undefined} aria-disabled={busy || undefined} aria-busy={busy || undefined}
            onClick={() => send({ type: "replace" })}>{busy ? <Working /> : t("skills.imp.rep_do")}</Button>
        </div>
      </>
    );
  }
  const error = sheet.view === "error" && sheet.code && sheet.code !== "exists" && sheet.code !== "invalid_name" && sheet.code !== "reserved" && sheet.code !== "name_link" ? ERRORS[sheet.code] : null;
  const alert = error && <Notice tone="bad" role="alert" title={t(`skills.imp.${error.title}`)} data-import-error={sheet.code}><span>{t(`skills.imp.${error.body}`)}</span></Notice>;
  if (error && error.action !== "retry") {
    const choose = error.action !== "close";
    return (
      <>
        {alert}
        <div className={ACTIONS}>
          {choose && cancel}
          {choose
            ? <Button data-step-focus="" onClick={() => void imp.choose(sheet.kind)}>{t(`skills.imp.${error.action}`)}</Button>
            : <Button variant="secondary" data-step-focus="" onClick={() => send({ type: "close" })}>{t("skills.imp.close")}</Button>}
        </div>
      </>
    );
  }
  const problem = sheet.nameProblem;
  const suggested = !problem && sheet.adjusted !== null && sheet.name === sheet.adjusted;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // A name that can't be used puts focus back on the field (typing alone never moves it).
    if (nameProblem(sheet.name)) (event.currentTarget as HTMLFormElement).querySelector("input")?.focus();
    send({ type: "submit" });
  };
  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-3">
      {alert}
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-13 font-semibold">{t("skills.imp.name_label")}</label>
        <Field id={id} dir="ltr" type="text" autoComplete="off" spellCheck={false} autoCapitalize="off" value={sheet.name} readOnly={busy}
          data-autofocus="" data-step-focus={busy || error ? undefined : ""} aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? `${id}h ${id}e` : suggested ? `${id}h ${id}a` : `${id}h`} className="w-full font-mono"
          onChange={(event) => send({ type: "rename", name: event.target.value })} />
        <p id={`${id}h`} className="m-0 text-13 text-muted">
          {t("skills.imp.name_hint")} <code dir="ltr" className="font-mono text-xs">weekly-report</code> <code dir="ltr" className="font-mono text-xs">review_pr</code>
        </p>
        {suggested && <p id={`${id}a`} className="m-0 text-13 text-fg">{t("skills.imp.name_adjusted")}</p>}
        {problem && (
          <p id={`${id}e`} role="alert" className="m-0 flex items-start gap-1.5 text-13 text-bad">
            <span aria-hidden="true" className="mt-0.5 shrink-0"><Icon name="alert" size={14} /></span>
            <span>{t(`skills.imp.e_${problem}`)}</span>
          </p>
        )}
      </div>
      {isSkillFile(sheet.kind, sheet.label) && <Notice tone="warn" data-only-this-file><span>{t("skills.imp.only_this_file")}</span></Notice>}
      <Notice tone="info" title={<>{t("skills.imp.scope_title")} <bdi dir="ltr" data-scope-folder className="ms-1 font-mono">{folderName(sheet.folder)}</bdi></>}>
        <span>{t("skills.imp.scope_body")}</span>
      </Notice>
      <div className={ACTIONS}>
        {cancel}
        {/* One button from "Import" / "Try again" to "Importing…", so focus stays on it. */}
        <Button type="submit" data-step-focus={busy || error ? "" : undefined} aria-disabled={busy || undefined} aria-busy={busy || undefined}>
          {busy ? <Working /> : t(error ? "skills.imp.retry" : "skills.imp.do_import")}
        </Button>
      </div>
    </form>
  );
}
