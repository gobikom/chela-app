import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { applyAppearance, currentTextSize, currentTheme, type Theme, type TextSize } from "../appearance";
import type { RestoredRecord } from "../bridge/desktop";
import type { Bot, PreferenceLanguage, Preferences } from "../bridge/management";
import type { PreferenceOutcome, SaveResult, SavedPreferences } from "../bridge/manager-client";
import { isOffered } from "../i18n";
import { useModelChoice } from "./model-choice";
import { DEFAULT_SAFETY, useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";

type Control = "language" | "sandbox" | "model" | "theme" | "textSize" | "notifications";
/** What a control just changed to. A model is its id; the default model is sent as null. */
type Change = { language?: PreferenceLanguage; sandbox?: SafetyChoice; model?: string; theme?: Theme; textSize?: TextSize; notifications?: boolean };

type Api = {
  notifications: boolean;
  theme: Theme;
  textSize: TextSize;
  /** The host has sent its remembered choices, so saving works. Before that (and on a host that cannot save) nothing is promised. */
  available: boolean;
  /** Tell the host about a change the person just made. Saves the full set, one at a time. */
  change: (change: Change) => void;
  /** The last save of a Display or Safety change failed (it still works until the app closes). */
  notSavedSettings: boolean;
  /** The last save of a model change failed. */
  notSavedModel: boolean;
  /** The saved model is no longer offered and the person has not picked one since. */
  modelGone: boolean;
  /** This is the first launch (no preferences file yet) and the Welcome overlay has not been dismissed in this session. */
  firstRun: boolean;
  /** Close the Welcome overlay for the rest of this session (also after a failed save: it shows again next launch). */
  markSeen: () => void;
  /** The Welcome overlay was reopened from Settings › About (it is not the first run). It never starts a task. */
  replaying: boolean;
  /** Reopen the Welcome overlay for the rest of this session. UI-only, the inverse of `markSeen`: it sends nothing. */
  replay: (opener?: HTMLElement | null) => void;
  /** The element that opened the replay; focus goes back to it when the overlay closes. */
  opener: HTMLElement | null;
  /** A Restore is running or its snapshot has not arrived: saves wait, so nothing built from the old state goes out after it. */
  restoring: boolean;
  /** The person asked the host to restore the last good settings: hold every save until it ends. */
  beginRestore: () => void;
  /**
   * The host answered. A record: it replaced its settings with exactly that. Saves stay held (and `restoring` stays true)
   * until a snapshot equal to it arrives; then local choices (made against the old state) are forgotten and that snapshot
   * is applied as it is. `null`: nothing changed, edits made meanwhile are sent now.
   */
  endRestore: (restored: RestoredRecord | null) => void;
};

export const PreferencesContext = createContext<Api | null>(null);

/** Null outside the desktop app and on a host that cannot save: then nothing is remembered and nothing promises it. */
export const usePreferences = () => useContext(PreferencesContext);

type Props = {
  /** The host's remembered choices from the last snapshot; null or absent when it cannot save. */
  preferences: Preferences | null | undefined;
  /** The stored bots from the last snapshot (a Restore replaces them too); null or absent when the host cannot save them. */
  bots?: Bot[] | null;
  /** A create or close is waiting for its result. */
  inFlight: boolean;
  /** A preferences save is waiting for its result. */
  saving: boolean;
  /** How the last save ended; null while one is in flight or before any. */
  outcome: PreferenceOutcome | null | undefined;
  save: (preferences: SavedPreferences) => SaveResult;
  children: ReactNode;
};

/**
 * Connects language, appearance, Safety and model choices to the host's `preferences.json` (managed mode only).
 * The snapshot is the source of truth, except for a control the person changed on this page: that one keeps its
 * local value. Shows nothing itself; a failed save reaches the Settings and AI services pages through the Api.
 */
export function PreferencesProvider({ preferences, bots = null, inFlight, saving, outcome, save, children }: Props) {
  const { i18n } = useTranslation();
  const mode = useSafetyMode();
  const { setPreset } = useSafetyChoice();
  const { select, reset, defaultModel, models } = useModelChoice();
  const touched = useRef(new Set<Control>());
  const values = useRef<Omit<Change, "model"> & { model?: string | null }>({});
  const latest = useRef({ preferences, mode, save, defaultModel });
  latest.current = { preferences, mode, save, defaultModel };
  const queued = useRef<Set<Control> | null>(null);
  const sent = useRef<Set<Control> | null>(null);
  const applied = useRef<string | null>(null);
  // Bumped by `endRestore` so the effect below runs again even when the snapshot itself did not change.
  const [epoch, setEpoch] = useState(0);
  // A Restore is in flight: `flush` sends nothing until it ends.
  const restoring = useRef(false);
  const [restoringShown, setRestoringShown] = useState(false);
  // What the host said it restored. The reply and the snapshot travel on different channels, so saves stay held
  // until a snapshot equal to it arrives: nothing built from the old state can undo the Restore.
  const restoredRecord = useRef<RestoredRecord | null>(null);
  // After a restore the host's unset language is the truth: the UI language and its cache must follow it once.
  const followUnsetLanguage = useRef(false);
  const [theme, setTheme] = useState(currentTheme);
  const [textSize, setTextSize] = useState(currentTextSize);
  const [localNotifications, setLocalNotifications] = useState<boolean>();
  const notifications = localNotifications ?? (preferences?.notifications === true);
  const [failed, setFailed] = useState<readonly Control[]>([]);
  const [modelPicked, setModelPicked] = useState(false);
  const [seen, setSeen] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const markSeen = useCallback(() => { setSeen(true); setReplaying(false); }, []);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const replay = useCallback((from?: HTMLElement | null) => { setOpener(from ?? null); setReplaying(true); }, []);

  // Fill in from the snapshot, but only when what the host holds changed, and never over a control the person changed.
  const signature = preferences ? `${preferences.language}|${preferences.sandbox}|${preferences.model}|${preferences.theme}|${preferences.textSize}|${mode}` : null;
  useEffect(() => {
    if (!preferences || signature === applied.current) return;
    applied.current = signature;
    // The wire can carry languages that are not offered in the UI yet.
    const language = preferences.language;
    if (!touched.current.has("language") && isOffered(language)) {
      void i18n.changeLanguage(language).catch(() => console.warn("language change failed"));
      try {
        localStorage.setItem("lang", language); // in-session cache only
      } catch {
        // Storage can be blocked: the language still applies.
      }
    } else if (!touched.current.has("language") && language === null && followUnsetLanguage.current) {
      // The restored record has no language: drop the cache and show the default, like a fresh launch.
      void i18n.changeLanguage("en").catch(() => console.warn("language change failed"));
      try {
        localStorage.removeItem("lang");
      } catch {
        // Storage can be blocked: the language still applies.
      }
    }
    followUnsetLanguage.current = false;
    // Safety is only used when the host lets a new task choose it.
    if (!touched.current.has("sandbox") && mode === "choose") setPreset(preferences.sandbox ?? DEFAULT_SAFETY);
    if (!touched.current.has("model")) {
      if (preferences.model) select(preferences.model);
      else reset();
    }
    const theme = touched.current.has("theme") ? undefined : preferences.theme ?? "dark";
    const size = touched.current.has("textSize") ? undefined : preferences.textSize;
    if (theme !== undefined) setTheme(theme);
    if (size !== undefined) setTextSize(size ?? "m");
    applyAppearance({ theme, size });
  }, [preferences, signature, epoch, mode, i18n, setPreset, select, reset]);

  // The catalog dropped a model the person picked (the model choice resets itself): forget it here too, so a later
  // language or Safety save does not send a dropped id.
  const picked = values.current.model;
  useEffect(() => {
    if (touched.current.has("model") && picked && !models.some((m) => m.id === picked)) {
      touched.current.delete("model");
      values.current.model = undefined;
      setModelPicked(false);
    }
  }, [models, picked]);

  const flush = useCallback(() => {
    const controls = queued.current;
    const { preferences: held, mode: safetyMode, save: send } = latest.current;
    if (!controls || !held || restoring.current) return;
    // Only offered choices enter values.current; untouched fields round-trip the wire-validated snapshot.
    const result = send({
      language: touched.current.has("language") ? values.current.language ?? null : held.language,
      sandbox: safetyMode !== "choose" ? null : touched.current.has("sandbox") ? values.current.sandbox ?? null : held.sandbox,
      model: touched.current.has("model") ? values.current.model ?? null : held.model,
      theme: touched.current.has("theme") ? values.current.theme ?? null : held.theme,
      textSize: touched.current.has("textSize") ? values.current.textSize ?? null : held.textSize,
      notifications: values.current.notifications ?? held.notifications,
    });
    if (result === "busy") return; // another command is pending: try again when it ends
    queued.current = null;
    if (result === "sent") sent.current = controls;
    else setFailed((all) => [...new Set([...all, ...controls])]);
  }, []);

  // How the last save ended: an accepted full save clears every failure; any other ending marks the controls it carried.
  useEffect(() => {
    const controls = sent.current;
    if (saving || !controls || outcome === null || outcome === undefined) return;
    sent.current = null;
    setFailed((all) => (outcome === "accepted" ? [] : [...new Set([...all, ...controls])]));
  }, [saving, outcome]);
  // Send what waited behind a create, close or earlier save (latest wins).
  const hasPreferences = preferences !== null && preferences !== undefined;
  useEffect(() => { flush(); }, [saving, inFlight, hasPreferences, flush]);

  const change = useCallback((next: Change) => {
    // Before the first snapshot with preferences the touch and value are still recorded: the snapshot must not
    // override them, and one save goes out when the preferences arrive.
    const controls = queued.current ?? new Set<Control>();
    if (isOffered(next.language)) {
      touched.current.add("language");
      controls.add("language");
      values.current.language = next.language;
    }
    if (next.sandbox !== undefined) {
      touched.current.add("sandbox");
      controls.add("sandbox");
      values.current.sandbox = next.sandbox;
    }
    if (next.model !== undefined) {
      touched.current.add("model");
      controls.add("model");
      values.current.model = next.model === latest.current.defaultModel ? null : next.model;
      setModelPicked(true);
    }
    if (next.theme !== undefined) {
      touched.current.add("theme");
      controls.add("theme");
      values.current.theme = next.theme;
      setTheme(next.theme);
    }
    if (next.textSize !== undefined) {
      touched.current.add("textSize");
      controls.add("textSize");
      values.current.textSize = next.textSize;
      setTextSize(next.textSize);
    }
    if (next.notifications !== undefined) {
      controls.add("notifications");
      values.current.notifications = next.notifications;
      setLocalNotifications(next.notifications);
    }
    applyAppearance({ theme: next.theme, size: next.textSize });
    queued.current = controls;
    flush();
  }, [flush]);

  const beginRestore = useCallback(() => {
    restoring.current = true;
    restoredRecord.current = null;
    setRestoringShown(true);
  }, []);

  // The restored snapshot arrived: forget choices made against the old state, apply it as it is, release the holds.
  const finishRestore = useCallback(() => {
    restoredRecord.current = null;
    touched.current.clear();
    values.current = {};
    queued.current = null;
    applied.current = null;
    // Its unset language wins over the cache, like a fresh launch.
    followUnsetLanguage.current = true;
    restoring.current = false;
    setEpoch((n) => n + 1);
    setLocalNotifications(undefined);
    setFailed([]);
    setModelPicked(false);
    setRestoringShown(false);
  }, []);

  const endRestore = useCallback((restored: RestoredRecord | null) => {
    if (restored) {
      restoredRecord.current = restored;
      // Still held: the snapshot in hand may be the old one. The effect below finishes when it equals the record.
      setEpoch((n) => n + 1);
      return;
    }
    restoring.current = false;
    setRestoringShown(false);
    flush();
  }, [flush]);

  useEffect(() => {
    const target = restoredRecord.current;
    if (target && preferences && bots && sameAsRestored(preferences, bots, target)) finishRestore();
  }, [preferences, bots, epoch, finishRestore]);

  const value = useMemo<Api>(() => ({
    available: hasPreferences,
    notifications,
    theme,
    textSize,
    change,
    notSavedSettings: failed.some((control) => control !== "model"),
    notSavedModel: failed.includes("model"),
    modelGone: preferences?.modelReset === true && !modelPicked,
    firstRun: (preferences?.firstRun === true && !seen) || replaying,
    markSeen,
    replaying,
    replay,
    opener,
    restoring: restoringShown,
    beginRestore,
    endRestore,
  }), [hasPreferences, notifications, theme, textSize, preferences?.modelReset, preferences?.firstRun, change, failed, modelPicked, seen, markSeen, replaying, replay, opener, restoringShown, beginRestore, endRestore]);
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

/** The snapshot holds exactly what the host said it restored (the closed preference fields and the bots). */
function sameAsRestored(held: Preferences, bots: Bot[], record: RestoredRecord): boolean {
  return held.language === record.language && held.sandbox === record.sandbox && held.model === record.model
    && held.theme === record.theme && held.textSize === record.textSize && held.notifications === record.notifications
    && bots.length === record.bots.length
    && bots.every((bot, i) => {
      const other = record.bots[i];
      return other !== undefined && bot.id === other.id && bot.name === other.name && bot.emoji === other.emoji && bot.folder === other.folder && bot.model === other.model;
    });
}
