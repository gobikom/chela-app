import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { hasNativePicker, pickFolder, PICKER_FAILED } from "../bridge/desktop";
import { FOLDER_OUTCOMES, type FolderOutcome, type Outcome } from "../bridge/manager-client";
import { Button } from "../ui/Button";
import { modelLabel, useModelChoice } from "./model-choice";
import { useSafetyChoice, useSafetyMode } from "./safety";

const TYPED = "typed";
const FOCUSABLE = 'input:not(:disabled), button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])';

/** What Tab can really reach: browsers visit one radio per group (the checked one, else the first). */
export function tabStops(root: HTMLElement): HTMLElement[] {
  const stops = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
  const radios = (name: string) =>
    stops.filter((o): o is HTMLInputElement => o instanceof HTMLInputElement && o.type === "radio" && o.name === name);
  return stops.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || el.name === "") return true;
    const group = radios(el.name);
    return el === (group.find((o) => o.checked) ?? group[0]);
  });
}

/** The last path segment ("~/Documents/shop" gives "shop"); the whole text when there is none. */
export function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}
const FIELD = "w-full rounded-md border border-control bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

const MODEL_ERROR = "ai.error.model_not_offered";
const FOLDER_ERROR: Record<FolderOutcome, string> = {
  folder_missing: "folder.error.missing",
  folder_not_a_folder: "folder.error.not_a_folder",
  folder_not_allowed: "folder.error.not_allowed",
  folder_unavailable: "folder.error.unavailable",
  folder_busy: "folder.error.busy",
};

/** The i18n key of an error for a finished create, or null when it went through (or is not an error). */
export function createErrorKey(outcome: Outcome | null): string | null {
  if (outcome === null || outcome === "accepted" || outcome === "duplicate") return null;
  if (outcome === "unknown") return "folder.error.unconfirmed";
  if (outcome === "model_not_offered") return MODEL_ERROR;
  return (FOLDER_OUTCOMES as readonly string[]).includes(outcome)
    ? FOLDER_ERROR[outcome as FolderOutcome]
    : `tabs.manager.${outcome}`;
}

type Props = {
  /** Recent work folders (display form), most recent first. */
  recent: string[];
  /** A create is waiting for the bridge's answer. */
  inFlight: boolean;
  /** The last create's outcome; read once `inFlight` drops after Start. */
  outcome: Outcome | null;
  /** Sends the create; false when it could not be sent at all. */
  start: (folder: string) => boolean;
  /** Leave the dialog and open Settings. */
  openSettings: () => void;
  /** Leave the dialog and open AI services. */
  openAiServices?: () => void;
  /** Close without starting (Cancel, Esc, backdrop) or after the bridge accepted. */
  close: (accepted: boolean) => void;
};

/** "+ New task": pick a recent folder or type a path, see the Safety level, start. The bridge validates the path. */
export function NewTaskDialog({ recent, inFlight, outcome, start, openSettings, openAiServices, close }: Props) {
  const { t } = useTranslation();
  const mode = useSafetyMode();
  const { preset } = useSafetyChoice();
  const modelChoice = useModelChoice();
  const { reset: resetModel } = modelChoice;
  const id = useId();
  const backdrop = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<string>(recent[0] ?? TYPED);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submitted = useRef(false);
  const alive = useRef(true);
  const [picking, setPicking] = useState(false);
  const canPick = hasNativePicker();
  const errorId = `${id}-error`;
  const modelError = error === MODEL_ERROR;
  const changeModel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    // Focus the first recent folder, or the path field when there is none.
    const first = panel.current?.querySelector<HTMLInputElement>('input[name="folder"]');
    (first ?? field.current)?.focus();
  }, []);

  // Make everything behind the dialog inert (no focus, no clicks, hidden from assistive tech), and undo on close.
  // Layout effect: the cleanup must run before the opener tries to take focus back.
  useLayoutEffect(() => {
    const marked: Element[] = [];
    for (let node: Element | null = backdrop.current; node && node !== document.body; node = node.parentElement) {
      for (const sibling of Array.from(node.parentElement?.children ?? [])) {
        if (sibling !== node && !sibling.hasAttribute("inert")) {
          sibling.setAttribute("inert", "");
          marked.push(sibling);
        }
      }
    }
    return () => marked.forEach((el) => el.removeAttribute("inert"));
  }, []);

  // A disabled Start that held focus must not drop it to the page: keep it inside the dialog while waiting.
  useEffect(() => {
    if (!inFlight) return;
    const active = document.activeElement;
    if (!active || active === document.body || (active instanceof HTMLButtonElement && active.disabled)) {
      panel.current?.focus();
    }
  }, [inFlight]);

  // The bridge's answer to the create this dialog sent: close on accepted, else show why and stay.
  useEffect(() => {
    if (inFlight || !submitted.current) return;
    submitted.current = false;
    const key = createErrorKey(outcome);
    if (key === null) {
      close(true);
      return;
    }
    setError(key);
    if (key === MODEL_ERROR) {
      // The list changed under the choice: fall back to the default, and point at where to pick again.
      resetModel();
      // Without a Change button (one model left) the Start button is the next step.
      (changeModel.current ?? panel.current?.querySelector<HTMLButtonElement>("[data-task-action=create]"))?.focus();
      return;
    }
    const checked = panel.current?.querySelector<HTMLInputElement>('input[name="folder"]:checked');
    (selected !== TYPED && checked ? checked : field.current)?.focus();
  }, [inFlight, outcome, close, selected, resetModel]);

  // Closing is refused while the create is waiting: the outcome decides whether the dialog stays.
  function dismiss() {
    if (!inFlight) close(false);
  }

  // The picked path only fills the typed field; the bridge validates it like any typed path.
  // Cancel changes nothing; a failure says so (fixed text) instead of looking like a cancel.
  async function choose() {
    setPicking(true);
    const picked = await pickFolder();
    if (!alive.current) return;
    setPicking(false);
    if (picked.kind === "picked") {
      setTyped(picked.path);
      setSelected(TYPED);
      setError(null);
    } else if (picked.kind === "failed") {
      setError(PICKER_FAILED);
    }
    field.current?.focus();
  }

  function submit() {
    const folder = selected === TYPED ? typed.trim() : selected;
    if (folder === "") {
      setError("folder.error.empty");
      field.current?.focus();
      return;
    }
    setError(null);
    submitted.current = true;
    if (!start(folder)) {
      submitted.current = false;
      setError("tabs.manager.not_sent");
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.stopPropagation();
      dismiss();
      return;
    }
    if (event.key !== "Tab") return;
    const items = panel.current ? tabStops(panel.current) : [];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div ref={backdrop} className="fixed inset-0 z-20 grid place-items-center overflow-y-auto bg-black/60 p-4" onMouseDown={(event) => {
      // preventDefault: otherwise the browser moves focus to <body> on mousedown, after "+" already took it back.
      if (event.target === event.currentTarget) { event.preventDefault(); dismiss(); }
    }}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="max-h-full w-full max-w-[520px] overflow-y-auto outline-none rounded-md border border-line bg-panel p-6 shadow-xl"
      >
        <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
          <h2 id={`${id}-title`} className="text-lg font-semibold">{t("newtask.title")}</h2>
          <fieldset className="mt-4">
            <legend id={`${id}-legend`} className="text-sm font-semibold">{t("newtask.folder")}</legend>
            <p className="mt-1 text-sm text-muted">{t("newtask.folder_hint")}</p>
            <div role="radiogroup" aria-labelledby={`${id}-legend`} aria-describedby={error && !modelError ? errorId : undefined} className="mt-2 flex flex-col gap-1">
              {recent.map((folder) => (
                <label
                  key={folder}
                  className="flex cursor-pointer items-center gap-3 rounded-md border border-line bg-bg px-3 py-2 text-sm motion-safe:transition-colors hover:bg-raised has-[:checked]:border-accent has-[:checked]:bg-accent/5 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent"
                >
                  <input
                    type="radio"
                    name="folder"
                    value={folder}
                    aria-label={folder}
                    checked={selected === folder}
                    onChange={() => { setSelected(folder); setError(null); }}
                    className="peer sr-only"
                  />
                  <span aria-hidden="true" className="grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-accent peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-accent" />
                  <span className="min-w-0 flex-1" title={folder}>
                    <span className="block truncate font-semibold">{basename(folder)}</span>
                    <span className="block truncate text-xs text-muted">{folder}</span>
                  </span>
                </label>
              ))}
            </div>
            <label htmlFor={`${id}-path`} className="mt-3 block text-sm text-muted">{t("newtask.type")}</label>
            <input
              ref={field}
              id={`${id}-path`}
              type="text"
              value={typed}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="~/Documents/my-project"
              aria-invalid={error !== null && !modelError}
              aria-describedby={error && !modelError ? errorId : undefined}
              onChange={(event) => { setTyped(event.target.value); setSelected(TYPED); setError(null); }}
              className={`mt-1 ${FIELD}`}
            />
            {canPick && (
              <Button variant="ghost" className="mt-2" disabled={picking || inFlight} onClick={() => void choose()}>
                {t("newtask.choose")}
              </Button>
            )}
            {error && !modelError && <p id={errorId} role="alert" className="mt-2 text-sm text-warn">{t(error)}</p>}
          </fieldset>
          {mode === "choose" && (
            <p className="mt-4 flex flex-wrap items-center gap-x-2 text-sm text-muted">
              <span>{t("newtask.safety", { level: t(`safety.short.${preset}`) })}</span>
              <button type="button" onClick={openSettings}
                className="rounded-md text-accent underline underline-offset-2 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                {t("newtask.change_safety")}
              </button>
            </p>
          )}
          {modelChoice.canChoose && modelChoice.selected && (
            <>
              <p className="mt-2 flex flex-wrap items-center gap-x-2 text-sm text-muted">
                <span title={modelChoice.selected.id}>
                  {t("newtask.model", {
                    model: modelLabel(modelChoice.selected.id),
                    service: t(`ai.provider.${modelChoice.selected.provider}`),
                  })}
                </span>
                <button ref={changeModel} type="button" onClick={openAiServices}
                  aria-describedby={modelError ? errorId : undefined}
                  className="rounded-md text-accent underline underline-offset-2 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                  {t("newtask.change_model")}
                </button>
              </p>
            </>
          )}
          {modelError && <p id={errorId} role="alert" className="mt-2 text-sm text-warn">{t(MODEL_ERROR)}</p>}
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="ghost" aria-disabled={inFlight || undefined} className={inFlight ? "cursor-not-allowed opacity-50" : ""} onClick={dismiss}>{t("safety.cancel")}</Button>
            <Button type="submit" data-task-action="create" disabled={inFlight}>{t("newtask.start")}</Button>
          </div>
        </form>
      </div>
    </div>
  );
}
