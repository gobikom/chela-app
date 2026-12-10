import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { hasNativePicker, pickFolder } from "../bridge/desktop";
import type { Outcome } from "../bridge/manager-client";
import { spoofable } from "../bridge/management";
import { useVisibleTask } from "../bridge/visible-task";
import { Button } from "../ui/Button";
import { ServiceRow, serviceProviders } from "./AiServices";
import { createErrorKey, tabStops } from "./NewTaskDialog";
import { useModelChoice } from "./model-choice";
import { PreferencesContext, usePreferences } from "./preferences";
import { SafetyChoiceSection } from "./SafetyChoice";
import { useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";

type Step = 1 | 2 | 3;
const NOTE = "mt-2 text-sm text-muted";

/** Starting a task from the Welcome's folder picker: the same create the New task dialog sends. */
export type FolderStart = {
  /** A new task may be started now (connected, room for another task). */
  available: boolean;
  /** Another command is waiting (create, close or a preferences save). */
  busy: boolean;
  /** A create is waiting for the bridge's answer. */
  inFlight: boolean;
  /** The last create's outcome; read once `inFlight` drops after a start. */
  outcome: Outcome | null;
  /** Sends the create; false when it could not be sent at all. */
  start: (folder: string) => boolean;
};

/**
 * First-run Welcome (desktop managed mode only): AI service, work folder, Safety. It reuses the controls that
 * already work and promises nothing new: no sign-in buttons. On the desktop app (native picker present) step 2
 * offers "Choose a folder…", which starts a new task in the picked folder exactly like the New task dialog
 * (the bridge validates it and records it in the recent folders) and then shows that task. Get started and
 * Skip each send the preferences once (which creates `preferences.json`, so it does not show again) and close it
 * for this session, even if the save fails. Rendered inside the visible task's owner, so the folder is the
 * visible task's.
 */
export function Welcome({ folderStart }: { folderStart?: FolderStart }) {
  const preferences = usePreferences();
  return preferences?.firstRun ? <Overlay folderStart={folderStart} /> : null;
}

/** Step 2's "Choose a folder…": native picker, then a create; fixed-text errors only (rule #21). */
function ChooseFolder({ folderStart, onStarted }: { folderStart: FolderStart; onStarted: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const submitted = useRef(false);
  const alive = useRef(true);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const { inFlight, outcome } = folderStart;
  // The bridge's answer to the create sent from here.
  useEffect(() => {
    if (inFlight || !submitted.current) return;
    submitted.current = false;
    const key = createErrorKey(outcome);
    if (key === null) {
      setStarted(true);
      onStarted();
    } else {
      setError(key);
      wrap.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
  }, [inFlight, outcome, onStarted]);

  async function choose() {
    setError(null);
    setStarted(false);
    setPicking(true);
    const picked = await pickFolder();
    if (!alive.current) return;
    setPicking(false);
    if (picked.kind === "cancelled") return;
    if (picked.kind === "failed") {
      setError("welcome.picker_failed");
      return;
    }
    submitted.current = true;
    if (!folderStart.start(picked.path)) {
      submitted.current = false;
      setError("tabs.manager.not_sent");
    }
  }

  const errorId = `${id}-error`;
  const show = folderStart.available || picking || submitted.current;
  return (
    <>
      {show && (
        <div ref={wrap} className="mt-3">
          <p id={`${id}-hint`} className="text-sm text-muted">{t("welcome.choose_hint")}</p>
          <Button
            variant="ghost"
            className="mt-2"
            data-welcome-choose
            aria-describedby={error ? `${id}-hint ${errorId}` : `${id}-hint`}
            disabled={picking || folderStart.busy}
            onClick={() => void choose()}
          >
            {t("newtask.choose")}
          </Button>
        </div>
      )}
      {error && <p id={errorId} role="alert" className="mt-2 text-sm text-warn">{t(error)}</p>}
      {/* Always mounted, so the confirmation is announced. */}
      <p role="status" className={started ? NOTE : "sr-only"}>{started ? t("welcome.folder_started") : ""}</p>
    </>
  );
}

function Overlay({ folderStart }: { folderStart?: FolderStart }) {
  const { t } = useTranslation();
  const preferences = usePreferences();
  const choice = useModelChoice();
  const mode = useSafetyMode();
  const { info } = useVisibleTask();
  const id = useId();
  const backdrop = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [step, setStep] = useState<Step>(1);
  // What the person picked in step 3. Radio clicks there are held back and sent once, with Get started.
  const picked = useRef<SafetyChoice | undefined>(undefined);
  // The session preset before the first pick, so Skip and Esc can put it back ("save nothing new").
  const { preset, setPreset } = useSafetyChoice();
  const presetNow = useRef(preset);
  presetNow.current = preset;
  const before = useRef(preset);

  // Everything behind the dialog is inert (no focus, no clicks, hidden from assistive tech), undone on close.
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

  // Focus goes to the step's heading on open and on every step change.
  useEffect(() => { heading.current?.focus(); }, [step]);
  // After a start from step 2 the picker button may go away (no room for a third task): keep focus in the dialog.
  const focusHeading = useCallback(() => {
    const active = document.activeElement;
    if (!active || active === document.body || !panel.current?.contains(active)) heading.current?.focus();
  }, []);
  const canPick = hasNativePicker();

  const finish = useCallback((withSafety: boolean) => {
    if (!preferences) return;
    const sandbox = withSafety ? picked.current : undefined;
    // Skip keeps the session in step with what is saved: undo a step-3 pick.
    if (!withSafety && picked.current !== undefined) setPreset(before.current);
    preferences.change(sandbox === undefined ? {} : { sandbox });
    preferences.markSeen();
  }, [preferences, setPreset]);
  const skip = () => finish(false);
  const skipRef = useRef(skip);
  skipRef.current = skip;
  // Esc is Skip, whichever element (or none) has focus.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        skipRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  function trapTab(event: ReactKeyboardEvent) {
    if (event.key !== "Tab") return;
    const items = panel.current ? tabStops(panel.current) : [];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current || document.activeElement === heading.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  // Step 3 shows the real Safety control, but a click only sets this session's choice; it is saved with Get started.
  const held = useMemo(() => preferences && ({
    ...preferences,
    change: (change: { sandbox?: SafetyChoice }) => {
      if (change.sandbox === undefined) return;
      if (picked.current === undefined) before.current = presetNow.current;
      picked.current = change.sandbox;
    },
  }), [preferences]);

  const providers = serviceProviders(choice.models, info);
  const folder = info === null || spoofable(info.folder) ? null : info.folder;
  const titles = { 1: "welcome.ai_title", 2: "welcome.folder_title", 3: "welcome.safety_title" } as const;
  const labelId = `${id}-label`;
  const stepId = `${id}-step`;

  return (
    <div ref={backdrop} className="fixed inset-0 z-30 grid place-items-center overflow-y-auto bg-bg/95 p-4">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelId}
        onKeyDown={trapTab}
        className="max-h-full w-full max-w-[560px] overflow-y-auto rounded-md border border-line bg-panel p-6 shadow-xl"
      >
        <p id={labelId} className="text-sm font-semibold text-accent">{t("welcome.label")}</p>
        <p id={stepId} className="mt-1 text-xs text-muted">{t("welcome.step", { n: step })}</p>
        <h1 ref={heading} tabIndex={-1} aria-describedby={stepId} className="mt-2 text-xl font-semibold outline-none">{t(titles[step])}</h1>

        {step === 1 && (
          <>
            <p className="mt-1 text-sm text-muted">{t("welcome.ai_sub")}</p>
            {providers.length > 0 && (
              <ul className="mt-4 divide-y divide-line rounded-md border border-line bg-bg">
                {providers.map((provider) => <ServiceRow key={provider} provider={provider} status={null} />)}
              </ul>
            )}
            <p className={NOTE}>{t("ai.cant_check")}</p>
          </>
        )}
        {step === 2 && (
          <>
            {folder !== null && (
              <p data-welcome-folder title={folder} className="mt-4 rounded-md border border-line bg-bg px-4 py-3 text-sm font-semibold">
                <bdi dir="ltr">{folder}</bdi>
              </p>
            )}
            <p className={NOTE}>{t("welcome.folder_sub")}</p>
            {canPick && folderStart && <ChooseFolder folderStart={folderStart} onStarted={focusHeading} />}
          </>
        )}
        {step === 3 && (
          <div className="mt-4">
            <PreferencesContext.Provider value={held}>
              <SafetyChoiceSection />
            </PreferencesContext.Provider>
            {mode === "choose" && <p className={NOTE}>{t("welcome.safety_sub")}</p>}
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" onClick={skip}>{t("welcome.skip")}</Button>
          <div className="flex gap-2">
            {step > 1 && <Button variant="ghost" onClick={() => setStep((step - 1) as Step)}>{t("welcome.back")}</Button>}
            {step < 3
              ? <Button onClick={() => setStep((step + 1) as Step)}>{t("welcome.continue")}</Button>
              : <Button onClick={() => finish(true)}>{t("welcome.start")}</Button>}
          </div>
        </div>
      </div>
    </div>
  );
}
