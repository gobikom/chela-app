import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { applyAppearance, currentTextSize, currentTheme, type Theme, type TextSize } from "../appearance";
import type { PreferenceLanguage, Preferences, Revision } from "../bridge/management";
import type { PreferenceOutcome, SaveResult, SavedPreferences } from "../bridge/manager-client";
import { isOffered, rememberLanguage } from "../i18n";
import { useModelChoice } from "./model-choice";
import { DEFAULT_SAFETY, useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";

type Control = "language" | "sandbox" | "model" | "theme" | "textSize" | "notifications";
/** What a control just changed to. A model is its id; the default model is sent as null. */
type Change = { language?: PreferenceLanguage; sandbox?: SafetyChoice; model?: string; theme?: Theme; textSize?: TextSize; notifications?: boolean };

const pick = ({ language, sandbox, model, theme, textSize, notifications }: SavedPreferences): SavedPreferences => ({ language, sandbox, model, theme, textSize, notifications });
const EMPTY: SavedPreferences = { language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null };

type Api = {
  notifications: boolean;
  theme: Theme;
  textSize: TextSize;
  /** The host has sent its remembered choices, so saving works. Before that (and on a host that cannot save) nothing is promised. */
  available: boolean;
  /** Tell the host about a change the person just made. Saves the full set, one at a time. */
  change: (change: Change) => void;
  /** The last save of a Display or Safety change did not save: the controls it carried show the saved value again (#395). */
  notSavedSettings: boolean;
  /** The last save of a model change failed. */
  notSavedModel: boolean;
  /** The last failed save was refused by the host because the settings changed since this page last saw them (`stale`, #369). */
  notSavedStale?: boolean;
  /**
   * The link dropped before the result of the last save: it may or may not have been saved, and the next snapshot cannot
   * prove which (the host updates memory before disk), so the line only says it could not be confirmed (#393).
   */
  notSavedUnconfirmed?: boolean;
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
};

export const PreferencesContext = createContext<Api | null>(null);

/** Null outside the desktop app and on a host that cannot save: then nothing is remembered and nothing promises it. */
export const usePreferences = () => useContext(PreferencesContext);

type Props = {
  /** The host's remembered choices from the last snapshot; null or absent when it cannot save. */
  preferences: Preferences | null | undefined;
  /** The revision of the snapshot `preferences` came from: the `base` of a write built from it (#369). */
  revision?: Revision | null;
  /** A create or close is waiting for its result. */
  inFlight: boolean;
  /** A preferences save is waiting for its result. */
  saving: boolean;
  /** How the last save ended; null while one is in flight or before any. */
  outcome: PreferenceOutcome | null | undefined;
  /** Counts snapshot frames; the first one after a save ended `unknown` is the host's word on the controls it carried (#393). */
  snapshotSeq?: number;
  /** The `snapshotSeq` at which the last save's `unknown` was reached, captured before the snapshot published with it advanced the count (#393). */
  preferencesUnknownAt?: number;
  /** The `snapshotSeq` at the latest link drop: the first snapshot after it is from the new link, and ends the hold on a refused save's value (#395). */
  linkDropSeq?: number;
  /** `base` is the revision of the snapshot the values were built from, never a newer one. */
  save: (preferences: SavedPreferences, base: Revision | null | undefined) => SaveResult;
  children: ReactNode;
};

/**
 * Connects language, appearance, Safety and model choices to the host's `preferences.json` (managed mode only).
 * The snapshot is the source of truth, except for a control the person changed on this page: that one keeps its
 * local value. Shows nothing itself; a failed save reaches the Settings and AI services pages through the Api.
 */
export function PreferencesProvider({ preferences, revision, inFlight, saving, outcome, snapshotSeq, preferencesUnknownAt, linkDropSeq, save, children }: Props) {
  const { i18n } = useTranslation();
  const mode = useSafetyMode();
  const { setPreset } = useSafetyChoice();
  const { select, reset, defaultModel, models } = useModelChoice();
  const touched = useRef(new Set<Control>());
  const values = useRef<Omit<Change, "model"> & { model?: string | null }>({});
  // Values and their revision are read together from one render, so a write is stamped with the token of the
  // snapshot it was built from.
  // After a refused save the host may hold the refused value in memory (its disk write failed, #414), so a snapshot is not
  // trusted over what this page knew was saved: until an accepted save or a snapshot from a new link, `hold` carries the last
  // confirmed values of the controls that save carried, and they stand in for the snapshot's. Other controls follow it. `confirmed` is the last accepted save, else the last snapshot
  // received while no write was unsettled.
  const confirmed = useRef<SavedPreferences | null>(null);
  const hold = useRef<{ values: Partial<SavedPreferences>; seq: number } | null>(null);
  const queued = useRef<Set<Control> | null>(null);
  const sent = useRef<Set<Control> | null>(null);
  // What the write in flight carried: once the host accepts it, this is the confirmed state and its language the cached one.
  const sentValues = useRef<SavedPreferences | null>(null);
  // A refused or lost write is on screen: nothing a snapshot says may reach the language cache until an accepted save.
  const unsettled = useRef(false);
  // A save that ended `unknown`: its controls keep their values until the first snapshot after it (`at`), then follow it.
  const lost = useRef<{ controls: Set<Control>; at: number } | null>(null);
  const applied = useRef<string | null>(null);
  // The last language known saved in this session (the one the app started with came from the cache of the last accepted
  // save): what a refused language switch goes back to when the host holds none.
  const savedLanguage = useRef(i18n.language);
  const [theme, setTheme] = useState(currentTheme);
  const [textSize, setTextSize] = useState(currentTextSize);
  const [localNotifications, setLocalNotifications] = useState<boolean>();
  const notifications = localNotifications ?? (preferences?.notifications === true);
  const [failed, setFailed] = useState<readonly Control[]>([]);
  const [stale, setStale] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [modelPicked, setModelPicked] = useState(false);
  // Bumped when a refused write's controls stop being pending edits, so the snapshot fills them in again.
  const [resync, setResync] = useState(0);
  // `hold` only changes together with a bump of `resync`, which is what refreshes this.
  const view = useMemo(() => (preferences && hold.current ? { ...preferences, ...hold.current.values } : preferences), [preferences, resync]); // eslint-disable-line react-hooks/exhaustive-deps
  const latest = useRef({ preferences: view, revision, mode, save, defaultModel, snapshotSeq, saving });
  latest.current = { preferences: view, revision, mode, save, defaultModel, snapshotSeq, saving };
  const [seen, setSeen] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const markSeen = useCallback(() => { setSeen(true); setReplaying(false); }, []);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const replay = useCallback((from?: HTMLElement | null) => { setOpener(from ?? null); setReplaying(true); }, []);

  // Fill in from the snapshot, but only when what the host holds changed, and never over a control the person changed.
  const signature = view ? `${view.language}|${view.sandbox}|${view.model}|${view.theme}|${view.textSize}|${mode}` : null;
  useEffect(() => {
    const preferences = view;
    if (!preferences || signature === applied.current) return;
    applied.current = signature;
    // The wire can carry languages that are not offered in the UI yet.
    const language = preferences.language;
    if (!touched.current.has("language") && isOffered(language)) {
      void i18n.changeLanguage(language).catch(() => console.warn("language change failed"));
      // The in-session cache and the saved language only follow a snapshot while no write is in flight, refused or lost (#395).
      if (!unsettled.current && !sent.current && !lost.current && !latest.current.saving) {
        savedLanguage.current = language;
        rememberLanguage(language);
      }
    }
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
  }, [view, signature, mode, i18n, setPreset, select, reset, resync]);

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

  // The save did not happen (or is not known to have): its controls follow the host snapshot again, the way a stale refusal
  // always did (#369). A control changed again since the send is a newer edit and keeps its value. The language cache is not
  // touched: it only ever held a language the host accepted.
  const undo = useCallback((controls: Iterable<Control>) => {
    for (const control of controls) {
      if (queued.current?.has(control)) continue;
      touched.current.delete(control);
      delete values.current[control];
      if (control === "notifications") setLocalNotifications(undefined);
      if (control === "model") setModelPicked(false);
      if (control === "language" && !isOffered(latest.current.preferences?.language)) {
        // The fill below skips a host with no language, so the refused one would stay on screen.
        void i18n.changeLanguage(savedLanguage.current).catch(() => console.warn("language change failed"));
      }
    }
    applied.current = null; // the fill must run even though the host values did not change since
    setResync((n) => n + 1);
  }, [i18n]);

  const flush = useCallback(() => {
    const controls = queued.current;
    const { preferences: held, revision: base, mode: safetyMode, save: send } = latest.current;
    if (!controls || !held) return;
    // Only offered choices enter values.current; untouched fields round-trip the confirmed snapshot values.
    const payload: SavedPreferences = {
      language: touched.current.has("language") ? values.current.language ?? null : held.language,
      sandbox: safetyMode !== "choose" ? null : touched.current.has("sandbox") ? values.current.sandbox ?? null : held.sandbox,
      model: touched.current.has("model") ? values.current.model ?? null : held.model,
      theme: touched.current.has("theme") ? values.current.theme ?? null : held.theme,
      textSize: touched.current.has("textSize") ? values.current.textSize ?? null : held.textSize,
      notifications: values.current.notifications ?? held.notifications,
    };
    const result = send(payload, base);
    if (result === "busy") return; // another command is pending: try again when it ends
    queued.current = null;
    if (result === "sent") {
      sent.current = controls;
      sentValues.current = payload;
      return;
    }
    // Offline or unsupported: nothing left the app, so the change is undone at once (#395). A lost earlier save stays unconfirmed.
    unsettled.current = true;
    setFailed((all) => [...new Set([...all, ...controls])]);
    setStale(false);
    undo(controls);
  }, [undo]);

  // How the last save ended. Accepted: every failure clears, the values sent are the confirmed ones, and the language, if it was
  // sent, reaches the cache. Unknown (the link dropped first): said so, settled below; it stays said until an accepted save, even
  // if a later write fails. Any other ending saved nothing: its controls are undone (#395), and (except stale, where the host
  // applied nothing and its snapshot is the truth) what this page last knew was saved stays on screen whatever a snapshot holds.
  useEffect(() => {
    const controls = sent.current;
    if (saving || !controls || outcome === null || outcome === undefined) return;
    sent.current = null;
    const payload = sentValues.current;
    sentValues.current = null;
    if (outcome === "unknown") {
      const at = preferencesUnknownAt ?? latest.current.snapshotSeq ?? 0;
      lost.current = { controls: new Set([...(lost.current?.controls ?? []), ...controls]), at: Math.min(at, lost.current?.at ?? at) };
      unsettled.current = true;
      setUnconfirmed(true);
      return;
    }
    if (outcome === "accepted") {
      lost.current = null;
      unsettled.current = false;
      const released = hold.current !== null;
      hold.current = null;
      if (payload) confirmed.current = payload;
      setFailed([]);
      setStale(false);
      setUnconfirmed(false);
      if (payload && controls.has("language") && isOffered(payload.language)) {
        savedLanguage.current = payload.language;
        rememberLanguage(payload.language);
      }
      if (released) {
        applied.current = null;
        setResync((n) => n + 1);
      }
      return;
    }
    unsettled.current = true;
    if (outcome === "stale") hold.current = null;
    else {
      const known = confirmed.current ?? (preferences ? pick(preferences) : EMPTY);
      const values: Partial<SavedPreferences> = { ...hold.current?.values };
      for (const control of controls) Object.assign(values, { [control]: known[control] });
      hold.current = { values, seq: hold.current?.seq ?? latest.current.snapshotSeq ?? 0 };
    }
    setFailed((all) => [...new Set([...all, ...controls])]);
    setStale(outcome === "stale");
    undo(controls);
  }, [saving, outcome, undo, preferencesUnknownAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // #393: the first snapshot after a lost result is the host's word on the controls it carried, whatever it says: they follow
  // it. The line stays (never "saved", never "failed"): that snapshot cannot prove the write landed.
  const snapshots = snapshotSeq ?? 0;
  // The first snapshot of a new link ends the hold: it shows what the host holds, and `unsettled` still keeps it out of the cache.
  useEffect(() => {
    const held = hold.current;
    if (!held || linkDropSeq === undefined || linkDropSeq < held.seq || snapshots <= linkDropSeq) return;
    hold.current = null;
    applied.current = null;
    setResync((n) => n + 1);
  }, [snapshots, linkDropSeq]);
  useEffect(() => {
    const held = lost.current;
    if (!held || !preferences || snapshots <= held.at) return;
    lost.current = null;
    undo(held.controls);
  }, [snapshots, preferences, undo]);
  // What this page last knew was saved: the snapshot, while no write is in flight, refused or unanswered.
  useEffect(() => {
    if (view && !sent.current && !lost.current && !saving) confirmed.current = pick(view);
  }, [view, saving, outcome, snapshots]);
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

  const value = useMemo<Api>(() => ({
    available: hasPreferences,
    notifications,
    theme,
    textSize,
    change,
    notSavedSettings: failed.some((control) => control !== "model"),
    notSavedModel: failed.includes("model"),
    notSavedStale: stale,
    notSavedUnconfirmed: unconfirmed,
    modelGone: preferences?.modelReset === true && !modelPicked,
    firstRun: (preferences?.firstRun === true && !seen) || replaying,
    markSeen,
    replaying,
    replay,
    opener,
  }), [hasPreferences, notifications, theme, textSize, preferences?.modelReset, preferences?.firstRun, change, failed, stale, unconfirmed, modelPicked, seen, markSeen, replaying, replay, opener]);
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}
