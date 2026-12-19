import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { Provider } from "../protocol";
import { hasNativePicker, pickFolder, PICKER_WAIT } from "../bridge/desktop";
import { usePickerWait } from "./usePickerWait";
import { spoofable, type PreferenceLanguage } from "../bridge/management";
import { useVisibleTask } from "../bridge/visible-task";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { ServiceRow, serviceProviders } from "./AiServices";
import { basename, tabStops } from "./folder";
import { isOffered } from "../i18n";
import { LanguageSwitch, rememberLanguage } from "./LanguageSwitch";
import { useModelChoice } from "./model-choice";
import { PreferencesContext, usePreferences } from "./preferences";
import { SafetyChoiceSection } from "./SafetyChoice";
import { useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";
import { isTypingIme } from "./shortcuts";

/** 0 language, 1 AI service, 2 folder, 3 Safety. */
type Step = 0 | 1 | 2 | 3;
const LAST: Step = 3;
/** Services that sign in with an account (a row each). Every other service uses an API key, which is only explained by `ai.keys.note`. */
const ACCOUNT_SERVICES: readonly Provider[] = ["claude_code", "chatgpt", "grok"];
/** Back and Skip: borderless text buttons (v6 .ghost), 28px tall. */
const QUIET = "inline-flex min-h-[28px] min-w-[28px] items-center justify-center rounded-md px-2 text-sm text-muted hover:bg-raised hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
/** The step heading takes focus from code only (never a tab stop): no ring. The global :focus-visible rule would draw a box around it. */
const NO_RING = { outline: "none" } as const;
const LINK = "inline-flex min-h-[28px] items-center gap-1.5 rounded-md px-1.5 text-sm text-accent-t hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const NOTE = "mt-2 text-sm text-muted";

/** Starting a task from the Welcome's folder picker: the same create the New task dialog sends. */
export type FolderStart = {
  /** A new task may be started (connected, room for another task). */
  available: boolean;
  /** Sends the create with the folder and this Safety level; false when it could not be sent at all. */
  start: (folder: string, sandbox: SafetyChoice | undefined) => boolean;
};

/**
 * First-run Welcome (desktop managed mode only): AI service, work folder, Safety. It reuses the controls that
 * already work and promises nothing new: no sign-in buttons. On the desktop app (native picker present) step 2
 * offers "Choose a folder…", which only records the picked folder. Get started then starts a new task there with
 * the step-3 Safety choice, through the same create as the New task dialog (the bridge validates the folder and
 * records it in the recent folders). Skip and Esc start nothing. Get started and Skip each send the preferences
 * once (which creates `preferences.json`, so it does not show again) and close it for this session, even if the
 * save fails. Rendered inside the visible task's owner, so the folder shown by default is the visible task's.
 */
export function Welcome({ folderStart }: { folderStart?: FolderStart }) {
  const preferences = usePreferences();
  return preferences?.firstRun ? <Overlay folderStart={folderStart} /> : null;
}

/** Step 2's "Choose a folder…": the native picker; the result is only recorded. Fixed-text errors only (rule #21). */
function ChooseFolder({ chosen, onPicked }: { chosen: boolean; onPicked: (folder: string) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [picking, setPicking] = useState(false);
  const [waiting, recheckWait] = usePickerWait();
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // After each pick the button waits out the picker's cooldown, disabled with a fixed reason (#242).
  async function choose() {
    if (waiting) return;
    setError(null);
    setPicking(true);
    const picked = await pickFolder();
    if (!alive.current) return;
    setPicking(false);
    recheckWait();
    if (picked.kind === "failed") setError("welcome.picker_failed");
    else if (picked.kind === "picked") onPicked(picked.path);
  }

  const errorId = `${id}-error`;
  const waitId = `${id}-wait`;
  const describedBy = [`${id}-hint`, error ? errorId : null, waiting ? waitId : null].filter(Boolean).join(" ");
  return (
    <>
      <div className="mt-3">
        <p id={`${id}-hint`} className="text-sm text-muted">{t("welcome.choose_hint")}</p>
        <Button
          variant="ghost"
          className="mt-2"
          aria-describedby={describedBy}
          disabled={picking || waiting}
          onClick={() => void choose()}
        >
          {t("newtask.choose")}
        </Button>
        {waiting && <p id={waitId} className="mt-2 text-sm text-muted">{t(PICKER_WAIT)}</p>}
      </div>
      {error && <p id={errorId} role="alert" className="mt-2 text-sm text-warn">{t(error)}</p>}
      {/* Always mounted, so the confirmation is announced. */}
      <p role="status" className={chosen ? NOTE : "sr-only"}>{chosen ? t("welcome.folder_chosen") : ""}</p>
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
  const [step, setStep] = useState<Step>(0);
  const [keys, setKeys] = useState(false);
  const replaying = preferences?.replaying === true;
  // The Replay button that opened a replay (passed explicitly, not read from activeElement): it gets focus back on close.
  const opener = useRef(preferences?.opener ?? null);
  // The folder picked in step 2: a task starts there only with Get started (after the Safety choice in step 3).
  const [chosen, setChosen] = useState<string | null>(null);
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  // What the person picked in step 3. Radio clicks there are held back and sent once, with Get started.
  const picked = useRef<SafetyChoice | undefined>(undefined);
  // The session preset before the first pick, so Skip and Esc can put it back ("save nothing new").
  const { preset, setPreset } = useSafetyChoice();
  const presetNow = useRef(preset);
  presetNow.current = preset;
  const before = useRef(preset);
  // The language picked in step 0. It already shows live; it is saved once, with Get started or Skip.
  const language = useRef<PreferenceLanguage | undefined>(undefined);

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
    const from = opener.current;
    return () => {
      marked.forEach((el) => el.removeAttribute("inert"));
      if (from?.isConnected) from.focus();
    };
  }, []);

  // Focus goes to the step's heading on open and on every step change.
  useEffect(() => { heading.current?.focus(); }, [step]);
  const canPick = hasNativePicker();

  const finish = useCallback((withSafety: boolean) => {
    if (!preferences) return;
    const sandbox = withSafety ? picked.current : undefined;
    // Get started with a picked folder: start the task there with the step-3 choice (else this session's level).
    // Sent before the preferences save, which waits for it (one command at a time). Skip starts nothing.
    // A replay never starts a task.
    const folder = chosenRef.current;
    if (withSafety && !replaying && folder !== null && folderStart?.available) folderStart.start(folder, sandbox);
    // Skip keeps the session in step with what is saved: undo a step-3 pick.
    if (!withSafety && picked.current !== undefined) setPreset(before.current);
    // The first run always sends the preferences (that creates the file). A replay sends only what was changed.
    const code = language.current;
    const change = { ...(sandbox === undefined ? {} : { sandbox }), ...(isOffered(code) ? { language: code } : {}) };
    if (!replaying || Object.keys(change).length > 0) preferences.change(change);
    if (isOffered(code)) rememberLanguage(code);
    preferences.markSeen();
  }, [preferences, setPreset, folderStart, replaying]);
  const skip = () => finish(false);
  const skipRef = useRef(skip);
  skipRef.current = skip;
  // Esc is Skip, whichever element (or none) has focus; never while an IME is composing (Thai IME).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isTypingIme(event)) return;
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

  // Steps 0 and 3 show the real Language and Safety controls, but a click only applies for this session; both are
  // saved once, with Get started or Skip. (Saving at once would create preferences.json and close the Welcome.)
  const held = useMemo(() => preferences && ({
    ...preferences,
    change: (change: { sandbox?: SafetyChoice; language?: PreferenceLanguage }) => {
      if (isOffered(change.language)) language.current = change.language;
      if (change.sandbox === undefined) return;
      if (picked.current === undefined) before.current = presetNow.current;
      picked.current = change.sandbox;
    },
  }), [preferences]);

  const providers = serviceProviders(choice.models, info);
  const accounts = providers.filter((p) => ACCOUNT_SERVICES.includes(p));
  // The folder shown: the picked one, else the launch folder. A name that could spoof (rule #21) shows a fixed
  // label instead; the picked path itself still goes to the create unchanged.
  const folder = chosen ?? (info === null ? null : info.folder);
  const folderHidden = folder !== null && spoofable(folder);
  const titles = { 1: "welcome.ai_title", 2: "welcome.folder_title", 3: "welcome.safety_title" } as const;
  const subs = { 0: null, 1: "welcome.ai_sub", 2: "welcome.folder_sub", 3: mode === "choose" ? "welcome.safety_sub" : null } as const;
  const labelId = `${id}-label`;
  const stepId = `${id}-step`;
  const keysId = `${id}-keys`;

  return (
    <div ref={backdrop} className="fixed inset-0 z-30 overflow-y-auto bg-bg">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelId}
        onKeyDown={trapTab}
        className="mx-auto flex w-full max-w-[520px] flex-col gap-[22px] px-4 pb-[72px] pt-10"
      >
        <div className="flex flex-col items-center gap-3.5 text-center">
          <span aria-hidden="true" className="grid h-14 w-14 place-items-center rounded-[17px] bg-accent font-mono text-icon-30 font-extrabold text-accent-fg shadow-[0_0_48px_-6px_hsl(var(--accent)/.45)]">❯</span>
          <p id={labelId} className="sr-only">{t("welcome.label")}</p>
          <p id={stepId} className="sr-only">{t("welcome.step", { n: step + 1 })}</p>
          <div className="flex flex-col gap-1">
            {step === 0 ? (
              <>
                {/* Bilingual on purpose: the person has not chosen a language yet. */}
                <h1 ref={heading} tabIndex={-1} aria-describedby={stepId} style={NO_RING} className="text-2xl font-semibold outline-none">
                  <span lang="en">{t("welcome.lang_title", { lng: "en" })}</span> · <span lang="th">{t("welcome.lang_title", { lng: "th" })}</span>
                </h1>
                <p className="text-sm text-muted">
                  <span lang="en">{t("welcome.lang_sub", { lng: "en" })}</span> · <span lang="th">{t("welcome.lang_sub", { lng: "th" })}</span>
                </p>
              </>
            ) : (
              <h1 ref={heading} tabIndex={-1} aria-describedby={stepId} style={NO_RING} className="text-2xl font-semibold outline-none">{t(titles[step])}</h1>
            )}
            {subs[step] !== null && <p className="text-sm text-muted">{t(subs[step])}</p>}
          </div>
        </div>

        <div className="flex flex-col gap-3">
          {step === 0 && (
            <PreferencesContext.Provider value={held}>
              <LanguageSwitch variant="cards" persist={false} />
            </PreferencesContext.Provider>
          )}
          {step === 1 && (
            <>
              {providers.length === 0 && <p className="text-sm text-muted">{t("welcome.ai_none")}</p>}
              {accounts.length > 0 && (
                <ul className="divide-y divide-row-line overflow-hidden rounded-2xl border border-card-line bg-card">
                  {accounts.map((provider) => <ServiceRow key={provider} provider={provider} status={null} />)}
                </ul>
              )}
              <button
                type="button"
                aria-expanded={keys}
                aria-controls={keysId}
                onClick={() => setKeys(!keys)}
                className={`${LINK} self-center`}
              >
                <Icon name="key" size={14} />
                {t("welcome.ai_keys")}
              </button>
              <div id={keysId} hidden={!keys}>
                {keys && (
                  <p className="rounded-2xl border border-card-line bg-card px-4 py-3 text-sm text-muted">{t("ai.keys.note")}</p>
                )}
              </div>
              <p className="text-center text-sm text-muted">{t("welcome.ai_honest")}</p>
            </>
          )}
          {step === 2 && (
            <>
              {folder !== null && (
                <div data-welcome-folder data-unshown={folderHidden || undefined} title={folderHidden ? undefined : folder}
                  className="flex items-center gap-3 rounded-2xl border border-card-line bg-card px-4 py-3.5 text-sm">
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-raised text-accent-t"><Icon name="folder" size={16} /></span>
                  {folderHidden ? (
                    <span className="font-semibold leading-snug">{t("ctx.folder_unshown")}</span>
                  ) : (
                    <span className="flex min-w-0 flex-col leading-snug">
                      <span className="font-semibold">{basename(folder)}</span>
                      <span className="truncate font-mono text-xs text-muted"><bdi dir="ltr">{folder}</bdi></span>
                    </span>
                  )}
                </div>
              )}
              {canPick && folderStart?.available && !replaying && <ChooseFolder chosen={chosen !== null} onPicked={setChosen} />}
            </>
          )}
          {step === 3 && (
            <>
              <PreferencesContext.Provider value={held}>
                <SafetyChoiceSection />
              </PreferencesContext.Provider>
            </>
          )}
        </div>

        <div className="flex flex-col items-center gap-3">
          {step < LAST
            ? <Button className="w-full" onClick={() => setStep((step + 1) as Step)}>{t("welcome.continue")}</Button>
            : <Button className="w-full" onClick={() => finish(true)}>{t("welcome.start")}</Button>}
          <div aria-hidden="true" className="flex items-center gap-1.5">
            {[0, 1, 2, 3].map((n) => (
              <span key={n} className={`h-1.5 rounded-full ${n === step ? "w-[18px] bg-accent" : "w-1.5 bg-dim"}`} />
            ))}
          </div>
          <div className="flex items-center gap-2">
            {step > 0 && <button type="button" className={QUIET} onClick={() => setStep((step - 1) as Step)}>{t("welcome.back")}</button>}
            <button type="button" className={QUIET} onClick={skip}>{t("welcome.skip")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
