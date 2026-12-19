import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { applyAppearance, currentTextSize, currentTheme, type Theme, type TextSize } from "../appearance";
import type { PreferenceLanguage, Preferences, Revision } from "../bridge/management";
import type { PreferenceOutcome, SaveResult, SavedPreferences } from "../bridge/manager-client";
import { DEFAULT_LANGUAGE, isOffered, rememberLanguage } from "../i18n";
import { useModelChoice } from "./model-choice";
import { DEFAULT_SAFETY, useSafetyChoice, useSafetyMode, type SafetyChoice, type SafetyMode } from "./safety";

const CONTROLS = ["language", "sandbox", "model", "theme", "textSize", "notifications"] as const;
type Control = (typeof CONTROLS)[number];
/** What the person changed and the host has not confirmed yet: field → latest value. A model is its id; the default model is null. */
type Edits = { language?: PreferenceLanguage; sandbox?: SafetyChoice; model?: string | null; theme?: Theme; textSize?: TextSize; notifications?: boolean };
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
  /**
   * The last failed save was refused by the host because the settings changed since this page last saw them
   * (`stale`): nothing was applied, so the line says "wasn't saved", not "works until you close" (#369).
   */
  notSavedStale?: boolean;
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
  /** The revision of the snapshot `preferences` came from. Read together with `preferences`, from the same render: the `base` of a write built from it (#369). */
  revision?: Revision | null;
  /** A create or close is waiting for its result. */
  inFlight: boolean;
  /** A preferences save is waiting for its result (and the snapshot after it). */
  saving: boolean;
  /** A bots save is waiting for its result. A preferences edit queued behind it goes out when it settles. */
  savingBots?: boolean;
  /** How the last save ended; null while one is in flight or before any. Read when `settled` moves. */
  outcome: PreferenceOutcome | null | undefined;
  /**
   * Counts the saves that are over. It moves in the same render as the snapshot that follows the save, so the
   * provider settles a write in the render that first shows its snapshot, never in a later effect (#369).
   */
  settled?: number;
  /** `base` is the revision of the snapshot the values were built from, never a newer one. */
  save: (preferences: SavedPreferences, base: Revision | null | undefined) => SaveResult;
  children: ReactNode;
};

/**
 * The write model (#369). The only durable source is the last host snapshot `{values, revision}`. Everything else
 * is an edit the person made after it, in one of two places:
 *  - `sent`: the edits on the wire. At most one write is out at a time; it stays until it SETTLES (its result has
 *    arrived and the snapshot after it is in the props: `settled` moved).
 *  - `queue`: edits made since. They wait for the settlement, then go out as ONE write built from the NEW snapshot.
 * A write is `snapshot.values` with only the edited fields replaced, and the revision of that same snapshot. No
 * edit is kept after its write settles: accepted, it is in the snapshot; refused, it is gone and the control shows
 * the host's value again. What the page shows is the snapshot overlaid with `sent` and `queue`, nothing more.
 */
type State = {
  queue: Edits | null;
  sent: { edits: Edits; settledAt: number } | null;
  /** The last `settled` count seen in the props. */
  settled: number;
  failed: readonly Control[];
  stale: boolean;
  /** Bumped when a language edit was refused: a host without a language puts the default back. */
  restore: number;
};
type Action =
  | { type: "edit"; edits: Edits }
  | { type: "sent"; taken: Edits; edits: Edits }
  | { type: "unsent"; taken: Edits }
  | { type: "props"; settled: number; outcome: PreferenceOutcome | null | undefined };

const fieldsOf = (edits: Edits) => CONTROLS.filter((control) => edits[control] !== undefined);

/** What is left of `queue` after `taken` went out: an edit made since (a different value) stays. */
function remainder(queue: Edits | null, taken: Edits): Edits | null {
  if (queue === null) return null;
  const rest: Record<string, unknown> = {};
  for (const control of CONTROLS) if (queue[control] !== undefined && queue[control] !== taken[control]) rest[control] = queue[control];
  return Object.keys(rest).length > 0 ? rest : null;
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "edit":
      return { ...state, queue: { ...state.queue, ...action.edits } };
    case "sent":
      return { ...state, queue: remainder(state.queue, action.taken), sent: { edits: action.edits, settledAt: state.settled } };
    case "unsent":
      return { ...state, queue: remainder(state.queue, action.taken), failed: [...new Set([...state.failed, ...fieldsOf(action.taken)])], stale: false };
    case "props": {
      if (action.settled === state.settled) return state;
      const next = { ...state, settled: action.settled };
      const { sent } = state;
      if (sent === null || action.settled <= sent.settledAt) return next;
      // The write is over. Whatever it carried is not an edit any more: saved, it is the host's value; refused, it is dropped.
      const fields = fieldsOf(sent.edits);
      if (action.outcome === "accepted") return { ...next, sent: null, failed: [], stale: false };
      return {
        ...next, sent: null, failed: [...new Set([...state.failed, ...fields])], stale: action.outcome === "stale",
        restore: fields.includes("language") ? state.restore + 1 : state.restore,
      };
    }
  }
}

/** The save payload: the snapshot's values with only the edited fields replaced. Nothing else is carried over. */
function payload(held: Preferences, edits: Edits, mode: SafetyMode): SavedPreferences {
  return {
    language: edits.language ?? held.language,
    sandbox: mode !== "choose" ? null : edits.sandbox ?? held.sandbox,
    model: edits.model !== undefined ? edits.model : held.model,
    theme: edits.theme ?? held.theme,
    textSize: edits.textSize ?? held.textSize,
    notifications: edits.notifications ?? held.notifications,
  };
}

/**
 * Connects language, appearance, Safety and model choices to the host's `preferences.json` (managed mode only).
 * Shows nothing itself; a failed save reaches the Settings and AI services pages through the Api.
 */
export function PreferencesProvider({ preferences, revision, inFlight, saving, savingBots = false, outcome, settled = 0, save, children }: Props) {
  const { i18n } = useTranslation();
  const mode = useSafetyMode();
  const { setPreset } = useSafetyChoice();
  const { select, reset, defaultModel, models } = useModelChoice();
  const [state, dispatch] = useReducer(reducer, settled, (count): State => ({ queue: null, sent: null, settled: count, failed: [], stale: false, restore: 0 }));
  // Settle in the render that first has the snapshot after the write, before anything is committed or clicked.
  if (settled !== state.settled) dispatch({ type: "props", settled, outcome });
  const latest = useRef({ save, defaultModel, models, preferences });
  latest.current = { save, defaultModel, models, preferences };
  const [initial] = useState(() => ({ theme: currentTheme(), textSize: currentTextSize() }));
  const [seen, setSeen] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const markSeen = useCallback(() => { setSeen(true); setReplaying(false); }, []);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const replay = useCallback((from?: HTMLElement | null) => { setOpener(from ?? null); setReplaying(true); }, []);

  // What the page shows: the snapshot, overlaid with what is on the wire and then what is queued.
  const edits: Edits = { ...state.sent?.edits, ...state.queue };
  const known = preferences !== null && preferences !== undefined;
  const hasPreferences = known;
  const language = edits.language ?? preferences?.language ?? null;
  const sandbox = edits.sandbox ?? (known ? preferences.sandbox ?? DEFAULT_SAFETY : undefined);
  const model = edits.model !== undefined ? edits.model : known ? preferences.model : undefined;
  const themeNow = edits.theme ?? (known ? preferences.theme ?? "dark" : undefined);
  const sizeNow = edits.textSize ?? (known ? preferences.textSize : undefined);
  const theme: Theme = themeNow ?? initial.theme;
  const textSize: TextSize = sizeNow === undefined ? initial.textSize : sizeNow ?? "m";
  const notifications = edits.notifications ?? (preferences?.notifications === true);
  const modelEdited = edits.model !== undefined;

  // Keep the session's own controls (language, Safety, model, document appearance) on what is shown.
  useEffect(() => {
    if (!isOffered(language)) return; // the wire can carry languages that are not offered in the UI yet
    if (i18n.language !== language) void i18n.changeLanguage(language).catch(() => console.warn("language change failed"));
    rememberLanguage(language);
  }, [language, i18n]);
  // A language the host refused, and a host that holds none: the person is not left on a language nothing remembers.
  useEffect(() => {
    if (state.restore === 0 || isOffered(latest.current.preferences?.language)) return;
    void i18n.changeLanguage(DEFAULT_LANGUAGE).catch(() => console.warn("language change failed"));
    rememberLanguage(DEFAULT_LANGUAGE);
  }, [state.restore, i18n]);
  // Safety is only used when the host lets a new task choose it.
  useEffect(() => {
    if (mode === "choose" && sandbox !== undefined) setPreset(sandbox);
  }, [sandbox, mode, setPreset]);
  useEffect(() => {
    if (model === undefined) return;
    if (model) select(model);
    else reset();
  }, [model, select, reset]);
  useLayoutEffect(() => { applyAppearance({ theme: themeNow, size: sizeNow }); }, [themeNow, sizeNow]);

  // Send what waits, once nothing is on the wire: ONE write from this render's snapshot and its revision.
  useEffect(() => {
    const taken = state.queue;
    if (taken === null || state.sent !== null || !preferences || !revision) return;
    const { save: send, models: offered } = latest.current;
    // A model the catalog dropped is not sent.
    const sendable: Edits = { ...taken };
    if (typeof sendable.model === "string" && !offered.some((m) => m.id === sendable.model)) delete sendable.model;
    const result = send(payload(preferences, sendable, mode), revision);
    if (result === "busy") return; // another command is pending: try again when it ends
    dispatch(result === "sent" ? { type: "sent", taken, edits: sendable } : { type: "unsent", taken });
  }, [state.queue, state.sent, preferences, revision, mode, saving, savingBots, inFlight]);

  const change = useCallback((next: Change) => {
    const edit: Edits = {};
    if (isOffered(next.language)) edit.language = next.language;
    if (next.sandbox !== undefined) edit.sandbox = next.sandbox;
    if (next.model !== undefined) edit.model = next.model === latest.current.defaultModel ? null : next.model;
    if (next.theme !== undefined) edit.theme = next.theme;
    if (next.textSize !== undefined) edit.textSize = next.textSize;
    if (next.notifications !== undefined) edit.notifications = next.notifications;
    dispatch({ type: "edit", edits: edit });
  }, []);

  const { failed, stale } = state;
  const value = useMemo<Api>(() => ({
    available: hasPreferences,
    notifications,
    theme,
    textSize,
    change,
    notSavedSettings: failed.some((control) => control !== "model"),
    notSavedModel: failed.includes("model"),
    notSavedStale: stale,
    modelGone: preferences?.modelReset === true && !modelEdited,
    firstRun: (preferences?.firstRun === true && !seen) || replaying,
    markSeen,
    replaying,
    replay,
    opener,
  }), [hasPreferences, notifications, theme, textSize, preferences?.modelReset, preferences?.firstRun, modelEdited, change, failed, stale, seen, markSeen, replaying, replay, opener]);
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}
