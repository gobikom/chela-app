import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { applyAppearance, currentTextSize, currentTheme, type Theme, type TextSize } from "../appearance";
import type { PreferenceLanguage, Preferences, Revision } from "../bridge/management";
import type { PreferenceOutcome, SaveResult, SavedPreferences } from "../bridge/manager-client";
import { forgetLanguage, isOffered, rememberLanguage } from "../i18n";
import { useModelChoice } from "./model-choice";
import { DEFAULT_SAFETY, useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";

export type Control = "language" | "sandbox" | "askCommands" | "model" | "theme" | "textSize" | "notifications" | "sidebarCollapsed";
/** What a control just changed to. A model is its id; the default model is sent as null. */
type Change = { language?: PreferenceLanguage; sandbox?: SafetyChoice; model?: string; theme?: Theme; textSize?: TextSize; notifications?: boolean; sidebarCollapsed?: boolean; askCommands?: boolean };
/** What `stage` accepts: a `Change`, plus the default model as null (a re-applied default pick, #404). */
type Staged = Omit<Change, "model"> & { model?: string | null };

/** The Settings tab each saved control lives on: the not-saved notice and the apply-again action show only there (#427, #404). */
export const TAB_OF: Record<Control, "ai" | "safety" | "display"> = { model: "ai", sandbox: "safety", askCommands: "safety", language: "display", theme: "display", textSize: "display", notifications: "display", sidebarCollapsed: "display" };

/** What a `stale` refusal dropped, kept for one explicit "Apply my change again" (#404): the values the refused write carried. */
type Offer = { values: Partial<Preferences>; at: number | undefined };

type Api = {
  notifications: boolean;
  /** The saved sidebar state; `null` while the host has none (or cannot save one). */
  sidebarCollapsed: boolean | null;
  theme: Theme;
  textSize: TextSize;
  /** The host has sent its remembered choices, so saving works. Before that (and on a host that cannot save) nothing is promised. */
  available: boolean;
  /** Tell the host about a change the person just made. Saves the full set, one at a time. */
  /** `onAccepted` runs once, and only when the very write that carries this change is accepted (#411). */
  change: (change: Change, onAccepted?: () => void) => void;
  /** The last save of a Display or Safety change did not save: the controls it carried show the saved value again (#395). */
  notSavedSettings: boolean;
  /** The last save of a model change failed. */
  notSavedModel: boolean;
  /** The last failed save was refused by the host because the settings changed since this page last saw them (`stale`, #369). */
  notSavedStale?: boolean;
  /**
   * The link dropped before the result of the last save: it may or may not have been saved, and the next snapshot cannot
   * prove which (the host may apply the write after the link dropped), so the line only says it could not be confirmed (#393).
   */
  notSavedUnconfirmed?: boolean;
  /**
   * Which controls the notice above is about: those whose last save failed, and those whose result was lost. Settings shows the
   * notice only on the tab of one of them (#427). Empty (or absent): the notice shows on every tab.
   */
  notSavedControls?: readonly Control[];
  /** Controls whose last save failed (not those whose result was lost). Empty with a failure flag: it is not tied to a control. */
  failedControls?: readonly Control[];
  /** Controls whose save result was lost (#393). Empty with `notSavedUnconfirmed`: it is not tied to a control. */
  unconfirmedControls?: readonly Control[];
  /** Controls whose change a `stale` refusal dropped and that the person may re-apply once (#404). They show the host's value meanwhile. */
  offered?: readonly Control[];
  /** The controls of a re-apply that is waiting for its result (#404). */
  applying?: readonly Control[];
  /** Controls whose re-apply was refused `stale` again: the change can no longer apply, they show what the host saved (#404). */
  gone?: readonly Control[];
  /** Controls whose re-apply the host accepted (#404). */
  applied?: readonly Control[];
  /** The re-apply can work now: the link is up and the snapshot after the refusal is on the page. */
  canApplyAgain?: boolean;
  /** Re-apply the refused change of these controls over the latest snapshot. Runs on click only, once; never automatic (#404). */
  applyAgain?: (controls: readonly Control[]) => void;
  /** The saved model, or one the person picked before it was saved, is no longer offered and they have not picked one since. */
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
  /** The link to the host is up. Absent counts as up (test hosts). Applying a change again needs it (#404). */
  connected?: boolean;
  /** A create or close is waiting for its result. */
  inFlight: boolean;
  /** A preferences save is waiting for its result. */
  saving: boolean;
  /** A bots save is waiting for its result: a preferences write returns busy until it settles, so one made meanwhile is sent when it does (#398). */
  savingBots?: boolean;
  /** How the last save ended; null while one is in flight or before any. */
  outcome: PreferenceOutcome | null | undefined;
  /** Counts snapshot frames; the first one after a save ended `unknown` is the host's word on the controls it carried (#393). */
  snapshotSeq?: number;
  /** The `snapshotSeq` at which the last save's `unknown` was reached, captured before the snapshot published with it advanced the count (#393). */
  preferencesUnknownAt?: number;
  /** The `snapshotSeq` when the last result arrived; an accepted save's controls follow the first snapshot newer than it (#400). */
  preferencesResultAt?: number;
  /** `base` is the revision of the snapshot the values were built from, never a newer one. */
  save: (preferences: SavedPreferences, base: Revision | null | undefined) => SaveResult;
  children: ReactNode;
};

/**
 * Connects language, appearance, Safety and model choices to the host's `preferences.json` (managed mode only).
 * The snapshot is the source of truth, except for a control the person changed on this page: that one keeps its
 * local value. Shows nothing itself; a failed save reaches the Settings and AI services pages through the Api.
 */
export function PreferencesProvider({ preferences, revision, connected = true, inFlight, saving, savingBots, outcome, snapshotSeq, preferencesUnknownAt, preferencesResultAt, save, children }: Props) {
  const { i18n } = useTranslation();
  // `i18n` changes identity when the language changes; the callbacks below must not, or their effects would run again.
  const i18nRef = useRef(i18n);
  i18nRef.current = i18n;
  const mode = useSafetyMode();
  const { setPreset, setAsk } = useSafetyChoice();
  const { select, reset, defaultModel, models } = useModelChoice();
  const touched = useRef(new Set<Control>());
  // While held, a control's revert target is the value the host accepted (`values`), not the old snapshot still on the page.
  const holding = useRef<{ controls: Set<Control>; at: number; values: Partial<Preferences> } | null>(null);
  // What the write in flight carried for each of its controls (a later edit overwrites `values.current` before the result arrives).
  const sentValues = useRef<Partial<Preferences>>({});
  const values = useRef<Omit<Change, "model"> & { model?: string | null }>({});
  // Values and their revision are read together from one render, so a write is stamped with the token of the
  // snapshot it was built from.
  const latest = useRef({ preferences, revision, mode, save, defaultModel, snapshotSeq, models, connected });
  latest.current = { preferences, revision, mode, save, defaultModel, snapshotSeq, models, connected };
  const queued = useRef<Set<Control> | null>(null);
  const sent = useRef<Set<Control> | null>(null);
  // The language the write in flight carried (every save carries the full record, so whichever control was edited): cached once
  // the host accepted it; none cleared the cache.
  const sentLanguage = useRef<PreferenceLanguage | null | undefined>(undefined);
  // A save ended `unknown` and the first snapshot after it has not arrived: the snapshot of the old link may or may not
  // hold it, so it must not reach the language cache. An accepted save or that settling snapshot ends it.
  const unknownOutstanding = useRef(false);
  // A save that ended `unknown`: its controls keep their values until the first snapshot after it (`at`), then follow it.
  const lost = useRef<{ controls: Set<Control>; at: number } | null>(null);
  const applied = useRef<string | null>(null);
  const [theme, setTheme] = useState(currentTheme);
  const [textSize, setTextSize] = useState(currentTextSize);
  const [localNotifications, setLocalNotifications] = useState<boolean>();
  const notifications = localNotifications ?? ((holding.current?.values.notifications ?? preferences?.notifications) === true);
  const [localSidebar, setLocalSidebar] = useState<boolean>();
  const sidebarCollapsed = localSidebar ?? holding.current?.values.sidebarCollapsed ?? preferences?.sidebarCollapsed ?? null;
  const [failed, setFailed] = useState<readonly Control[]>([]);
  const [stale, setStale] = useState(false);
  // The flag and its controls move together in one state, so every update is a functional one over the latest value: two outcomes
  // handled in the same batch never restore an entry the first one removed (#404).
  const [lostLine, setLostLine] = useState<{ on: boolean; controls: readonly Control[] }>({ on: false, controls: [] });
  const unconfirmed = lostLine.on;
  const unconfirmedControls = lostLine.controls;
  // Which controls the lost saves carried; only picks the Settings tab that shows the notice (#427). A lost save that carried none
  // (the first-run Welcome skip) is still unconfirmed, and shows on every tab.
  // #404: what a `stale` refusal dropped (`offer`), the controls of a re-apply not yet sent (`againQueued`) and in flight
  // (`againSent`), and how the re-apply ended (`gone`, `applied`). Offered values are only ever sent by `applyAgain`, on a click.
  const offerRef = useRef<Offer>({ values: {}, at: undefined });
  const [offer, setOfferState] = useState<Offer>(offerRef.current);
  const setOffer = useCallback((update: (was: Offer) => Offer) => {
    offerRef.current = update(offerRef.current);
    setOfferState(offerRef.current);
  }, []);
  const againQueued = useRef(new Set<Control>());
  const againSent = useRef(new Set<Control>());
  const [applying, setApplying] = useState<readonly Control[]>([]);
  const [gone, setGone] = useState<readonly Control[]>([]);
  const [appliedAgain, setApplied] = useState<readonly Control[]>([]);
  // A later outcome for a control replaces that control's earlier one: a new failure ends its lost-result line, and a lost result ends its failure (#404).
  const supersedeLost = useCallback((controls: Iterable<Control>) => {
    const refused = new Set(controls);
    setLostLine((was) => {
      const rest = was.controls.filter((control) => !refused.has(control));
      return rest.length === was.controls.length ? was : { on: rest.length > 0, controls: rest };
    });
  }, []);
  const [modelPicked, setModelPicked] = useState(false);
  // A model the person picked left the catalog before it was saved (#394): said with the existing model-gone line.
  const [modelDropped, setModelDropped] = useState(false);
  // What to do once the host accepted a notifications write (#411): `pingNext` belongs to the next write, `pingSent` to the one in
  // flight. It is bound when the write is sent and never moves to a later one.
  const pingNext = useRef<(() => void) | undefined>(undefined);
  const pingSent = useRef<(() => void) | undefined>(undefined);
  // The provider's own send gate: closed from the moment a write is sent until its result has been handled, so a second write
  // (the manager allows one once it has the snapshot, possibly before this page handled the result) cannot replace the first's
  // bookkeeping.
  const writing = useRef(false);
  // An accepted save whose snapshot has not arrived: its controls keep the accepted value until the first snapshot newer than `at`.
  // Bumped when a refused write's controls stop being pending edits, so the snapshot fills them in again.
  const [resync, setResync] = useState(0);
  const [seen, setSeen] = useState(false);
  const [replaying, setReplaying] = useState(false);
  // While the first-run Welcome is up, nothing may be written: a save creates the preferences file and ends the first run.
  const firstRunOpen = useRef(false);
  firstRunOpen.current = preferences?.firstRun === true && !seen && !replaying;
  const markSeen = useCallback(() => { setSeen(true); setReplaying(false); }, []);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const replay = useCallback((from?: HTMLElement | null) => { setOpener(from ?? null); setReplaying(true); }, []);

  // Fill in from the snapshot, but only when what the host holds changed, and never over a control the person changed.
  const signature = preferences ? `${preferences.language}|${preferences.sandbox}|${preferences.model}|${preferences.theme}|${preferences.textSize}|${preferences.askCommands}|${mode}` : null;
  useEffect(() => {
    if (!preferences || signature === applied.current) return;
    applied.current = signature;
    const host = holding.current ? { ...preferences, ...holding.current.values } : preferences; // an accepted value being held stands in for the old snapshot
    // The wire can carry languages that are not offered in the UI yet.
    const language = host.language;
    if (!touched.current.has("language") && isOffered(language)) {
      void i18n.changeLanguage(language).catch(() => console.warn("language change failed"));
      // The in-session cache follows a snapshot (the host's saved value) unless a write is in flight or its result is unknown (#395).
      if (!sent.current && !unknownOutstanding.current) rememberLanguage(language);
    }
    // Safety is only used when the host lets a new task choose it.
    if (!touched.current.has("sandbox") && mode === "choose") setPreset(host.sandbox ?? DEFAULT_SAFETY);
    if (!touched.current.has("askCommands")) setAsk(host.askCommands === true);
    if (!touched.current.has("model")) {
      if (host.model) select(host.model);
      else reset();
    }
    const theme = touched.current.has("theme") ? undefined : host.theme ?? "system";
    const size = touched.current.has("textSize") ? undefined : host.textSize;
    if (theme !== undefined) setTheme(theme);
    if (size !== undefined) setTextSize(size ?? "m");
    applyAppearance({ theme, size });
  }, [preferences, signature, mode, i18n, setPreset, setAsk, select, reset, resync]);

  // The catalog dropped a model the person picked (the model choice resets itself): forget it here too, so a later
  // language or Safety save does not send a dropped id.
  const picked = values.current.model;
  useEffect(() => {
    if (touched.current.has("model") && picked && !models.some((m) => m.id === picked)) {
      touched.current.delete("model");
      values.current.model = undefined;
      // Nothing is left to send for it: an unsent pick is replaced by the saved model in the payload (flush reads `held.model`).
      queued.current?.delete("model");
      // Nothing else was waiting: no write at all (an empty queue is otherwise a deliberate first-run Skip, which sends the saved values) (#404).
      if (queued.current?.size === 0) queued.current = null;
      // A re-apply of it that was still waiting to be sent goes with it: nothing is left to send, so nothing may stay "applying" (#404).
      if (againQueued.current.delete("model")) finishAgain(["model"], setOffer, setApplying);
      setModelPicked(false);
      setModelDropped(true);
    }
  }, [models, picked, setOffer]);

  // The save did not happen (or is not known to have): its controls follow the host snapshot again, the way a stale refusal
  // always did (#369). A control changed again since the send is a newer edit and keeps its value. The language cache is not
  // touched: it only ever held a language the host accepted.
  const release = useCallback((controls: Iterable<Control>, fallbackLanguage: boolean) => {
    for (const control of controls) {
      if (queued.current?.has(control)) continue;
      touched.current.delete(control);
      delete values.current[control];
      if (control === "notifications") setLocalNotifications(undefined);
      if (control === "sidebarCollapsed") setLocalSidebar(undefined);
      if (control === "model") setModelPicked(false);
      if (fallbackLanguage && control === "language" && !isOffered(latest.current.preferences?.language)) {
        // The fill below skips a host with no language, so the refused one would stay on screen: back to the default.
        void i18nRef.current.changeLanguage("en").catch(() => console.warn("language change failed"));
      }
    }
    applied.current = null; // the fill must run even though the host values did not change since
    setResync((n) => n + 1);
  }, []);
  const undo = useCallback((controls: Iterable<Control>) => {
    release(controls, true);
  }, [release]);

  const flush = useCallback(() => {
    const controls = queued.current;
    const { preferences: held, revision: base, mode: safetyMode, save: send } = latest.current;
    if (!controls || !held || writing.current) return;
    // Only offered choices enter values.current; every untouched field is the current snapshot's.
    const language = touched.current.has("language") ? values.current.language ?? null : held.language;
    const notifications = values.current.notifications ?? held.notifications;
    const sidebarCollapsed = values.current.sidebarCollapsed ?? held.sidebarCollapsed;
    const askCommands = values.current.askCommands ?? held.askCommands;
    const result = send({
      language,
      sandbox: safetyMode !== "choose" ? null : touched.current.has("sandbox") ? values.current.sandbox ?? null : held.sandbox,
      model: touched.current.has("model") ? values.current.model ?? null : held.model,
      theme: touched.current.has("theme") ? values.current.theme ?? null : held.theme,
      textSize: touched.current.has("textSize") ? values.current.textSize ?? null : held.textSize,
      notifications,
      sidebarCollapsed,
      // Sent only once there is a choice: without one the host keeps what it has.
      ...(typeof askCommands === "boolean" && { askCommands }),
    }, base);
    if (result === "busy") return; // another command is pending: try again when it ends
    queued.current = null;
    const ping = controls.has("notifications") ? pingNext.current : undefined;
    if (controls.has("notifications")) pingNext.current = undefined;
    if (result === "sent") {
      againSent.current = new Set([...controls].filter((control) => againQueued.current.has(control)));
      for (const control of againSent.current) againQueued.current.delete(control);
      sent.current = controls;
      sentValues.current = Object.fromEntries([...controls].map((control) => [control, control === "notifications" ? notifications : control === "sidebarCollapsed" ? sidebarCollapsed : values.current[control] ?? null]));
      writing.current = true;
      pingSent.current = notifications === true ? ping : undefined;
      sentLanguage.current = language === null ? null : isOffered(language) ? language : undefined; // an unoffered one is left alone
      return;
    }
    // Offline or unsupported: nothing left the app, so the change is undone at once (#395). A lost earlier save stays unconfirmed.
    setFailed((all) => [...new Set([...all, ...controls])]);
    supersedeLost(controls);
    setStale(false);
    undo(controls);
    const refused = [...controls].filter((control) => againQueued.current.has(control));
    for (const control of refused) againQueued.current.delete(control);
    finishAgain(refused, setOffer, setApplying);
  }, [undo, setOffer, supersedeLost]);

  // How the last save ended. Accepted: every failure clears and the language, if it was sent, reaches the cache. Unknown (the
  // link dropped first): said so, settled below; it stays said until an accepted save, even if a later write fails. Any other
  // ending saved nothing, and the host's memory is unchanged by it (it writes the disk first): the controls it carried are
  // undone and follow the snapshot again (#395).
  useEffect(() => {
    const controls = sent.current;
    if (saving || !controls || outcome === null || outcome === undefined) return;
    sent.current = null;
    const ping = pingSent.current;
    pingSent.current = undefined;
    const language = sentLanguage.current;
    sentLanguage.current = undefined;
    const again = againSent.current;
    againSent.current = new Set();
    const againList = [...again];
    // A page-side signal that the provider handled a save's result (read by the e2e suite; nothing else uses it).
    if (typeof document !== "undefined") document.documentElement.dataset.prefSettled = String(Number(document.documentElement.dataset.prefSettled ?? 0) + 1);
    if (outcome === "unknown") {
      const at = preferencesUnknownAt ?? latest.current.snapshotSeq ?? 0;
      lost.current = { controls: new Set([...(lost.current?.controls ?? []), ...controls]), at: Math.min(at, lost.current?.at ?? at) };
      finishAgain(againList, setOffer, setApplying); // unconfirmed: never offered again, never said saved or not saved (#393)
      unknownOutstanding.current = true;
      setLostLine((was) => ({ on: true, controls: [...new Set([...was.controls, ...controls])] }));
      setFailed((all) => all.filter((control) => !controls.has(control)));
    } else if (outcome === "accepted") {
      lost.current = null;
      unknownOutstanding.current = false;
      setFailed([]);
      setStale(false);
      setLostLine({ on: false, controls: [] });
      if (language) rememberLanguage(language);
      else if (language === null) forgetLanguage();
      if (againList.length > 0) {
        finishAgain(againList, setOffer, setApplying);
        setGone((all) => all.filter((control) => !again.has(control)));
        setApplied((all) => [...new Set([...all, ...againList])]);
      }
      // The host holds these values now (#400): once its snapshot is here the controls follow it again, so a later save does
      // not resend an old pick over what changed elsewhere. The result and its snapshot are normally published together; if the
      // link dropped between them the page still shows the OLD snapshot, and releasing now would roll the accepted values back
      // (and the fill would put an older language in the cache): the controls wait for the first snapshot after the result.
      // A control edited again since the send is queued and keeps its value.
      const resultAt = preferencesResultAt;
      if (resultAt === undefined || (latest.current.snapshotSeq ?? 0) > resultAt) release(controls, false);
      else holding.current = { controls: new Set([...(holding.current?.controls ?? []), ...controls]), at: Math.min(resultAt, holding.current?.at ?? resultAt), values: { ...holding.current?.values, ...sentValues.current } };
      ping?.();
    } else {
      setFailed((all) => [...new Set([...all, ...controls])]);
      supersedeLost(controls);
      setStale(outcome === "stale");
      if (outcome === "stale") {
        // Keep what the refused write carried before `undo` forgets it, for controls the person has not edited since (a queued
        // control is a newer edit and wins). A refused re-apply is not offered again: it can no longer apply.
        const carried = [...controls].filter((control) => !again.has(control) && !queued.current?.has(control));
        if (carried.length > 0) {
          setGone((all) => all.filter((control) => !carried.includes(control))); // a fresh offer replaces an old refusal of the same control
          setApplied((all) => all.filter((control) => !carried.includes(control)));
          const at = preferencesResultAt;
          setOffer((was) => ({
            values: { ...was.values, ...Object.fromEntries(carried.map((control) => [control, sentValues.current[control] ?? null])) },
            at: at === undefined ? was.at : Math.min(at, was.at ?? at),
          }));
        }
        if (againList.length > 0) setGone((all) => [...new Set([...all, ...againList])]);
      }
      finishAgain(againList, setOffer, setApplying);
      undo(controls);
    }
    writing.current = false;
    // A lost result is reconciled with its snapshot first (below); the queue is built from the reconciled values.
    if (outcome !== "unknown") flush(); // what waited behind this write
  }, [saving, outcome, undo, release, flush, preferencesUnknownAt, preferencesResultAt, setOffer, supersedeLost]);

  // An accepted save's controls follow the first snapshot after its result (#400).
  const arrived = snapshotSeq ?? 0;
  useEffect(() => {
    const held = holding.current;
    if (!held || arrived <= held.at) return;
    holding.current = null;
    release(held.controls, false);
  }, [arrived, release]);

  // #393: the first snapshot after a lost result is the host's word on the controls it carried, whatever it says: they follow
  // it. The line stays (never "saved", never "failed"): that snapshot cannot prove the write landed.
  const snapshots = snapshotSeq ?? 0;
  useEffect(() => {
    const held = lost.current;
    if (!held || !preferences || snapshots <= held.at) return;
    lost.current = null;
    unknownOutstanding.current = false; // settled: the snapshot fill may cache again (the line itself stays until an accepted save)
    // Re-check the cache now the gate is open: the fill only runs again when the snapshot signature changes.
    if (!sent.current && !touched.current.has("language") && isOffered(preferences.language)) rememberLanguage(preferences.language);
    undo(held.controls);
    flush();
  }, [snapshots, preferences, undo, flush]);
  // Send what waited behind a create, close or earlier save (latest wins).
  const hasPreferences = preferences !== null && preferences !== undefined;
  useEffect(() => { flush(); }, [saving, savingBots, inFlight, hasPreferences, flush]);

  // Records a change the way a control does: touched, its value, and the live effect. Sends nothing (the caller flushes).
  const stage = useCallback((next: Staged) => {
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
    if (next.askCommands !== undefined) {
      touched.current.add("askCommands");
      controls.add("askCommands");
      values.current.askCommands = next.askCommands;
    }
    if (next.model !== undefined) {
      touched.current.add("model");
      controls.add("model");
      values.current.model = next.model === latest.current.defaultModel ? null : next.model;
      setModelPicked(true);
      setModelDropped(false);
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
    if (next.sidebarCollapsed !== undefined) {
      controls.add("sidebarCollapsed");
      values.current.sidebarCollapsed = next.sidebarCollapsed;
      setLocalSidebar(next.sidebarCollapsed);
    }
    applyAppearance({ theme: next.theme, size: next.textSize });
    queued.current = controls;
  }, []);

  const change = useCallback((next: Change, onAccepted?: () => void) => {
    // A newer edit of a control wins over what a refusal kept for it (#404).
    const edited = (Object.keys(next) as Control[]).filter((control) => next[control] !== undefined);
    if (edited.length > 0) {
      for (const control of edited) againQueued.current.delete(control);
      setOffer((was) => ({ ...was, values: Object.fromEntries(Object.entries(was.values).filter(([control]) => !edited.includes(control as Control))) }));
      const tabs = new Set(edited.map((control) => TAB_OF[control]));
      const here = (control: Control) => tabs.has(TAB_OF[control]);
      setApplying((all) => (all.some(here) ? all.filter((control) => !edited.includes(control)) : all));
      setGone((all) => (all.some(here) ? all.filter((control) => !here(control)) : all));
      setApplied((all) => (all.some(here) ? all.filter((control) => !here(control)) : all));
    }
    // A sidebar choice made during the Welcome waits for the Welcome's own first save and goes out in it (never a write of its own).
    if (firstRunOpen.current && edited.length === 1 && edited[0] === "sidebarCollapsed") {
      values.current.sidebarCollapsed = next.sidebarCollapsed;
      setLocalSidebar(next.sidebarCollapsed);
      return;
    }
    stage(next);
    if (next.notifications !== undefined) pingNext.current = onAccepted;
    flush();
  }, [flush, stage, setOffer]);

  // The person's one explicit click on "Apply my change again" (#404). The refused values are staged like a fresh edit, so the
  // write is built from the LATEST snapshot and its revision, with only these controls changed (#389, #400). Never called by the app.
  const arrivedNow = snapshotSeq ?? 0;
  const canApplyAgain = hasPreferences && connected && (offer.at === undefined || arrivedNow > offer.at);
  const applyAgain = useCallback((controls: readonly Control[]) => {
    const now = latest.current;
    const kept = offerRef.current;
    if (!now.preferences || !now.connected || (kept.at !== undefined && (now.snapshotSeq ?? 0) <= kept.at)) return;
    if (againQueued.current.size > 0 || againSent.current.size > 0) return; // one re-apply at a time
    const next: Staged = {};
    const staged: Control[] = [];
    const dropped: Control[] = [];
    for (const control of controls) {
      if (!(control in kept.values)) continue;
      const value = kept.values[control];
      if (control === "language" && typeof value === "string" && isOffered(value)) {
        next.language = value;
        void i18nRef.current.changeLanguage(value).catch(() => console.warn("language change failed"));
      } else if (control === "sandbox" && now.mode === "choose" && typeof value === "string") {
        next.sandbox = value as SafetyChoice;
        setPreset(value as SafetyChoice);
      } else if (control === "askCommands" && typeof value === "boolean") {
        next.askCommands = value;
        setAsk(value);
      } else if (control === "model") {
        if (typeof value === "string" && !now.models.some((model) => model.id === value)) {
          setModelDropped(true); // the model left the catalog: said with the existing model-gone line, never re-sent
          dropped.push(control);
          continue;
        }
        if (typeof value === "string") { next.model = value; select(value); }
        else { next.model = null; reset(); }
      } else if ((control === "theme" || control === "textSize") && typeof value === "string") {
        if (control === "theme") next.theme = value as Theme;
        else next.textSize = value as TextSize;
      } else if (control === "notifications" && typeof value === "boolean") {
        next.notifications = value;
      } else if (control === "sidebarCollapsed" && typeof value === "boolean") {
        next.sidebarCollapsed = value;
      } else {
        dropped.push(control);
        continue;
      }
      staged.push(control);
    }
    const settled = new Set<Control>([...staged, ...dropped]);
    const tabs = new Set(settled.size > 0 ? [...settled].map((control) => TAB_OF[control]) : []);
    setGone((all) => all.filter((control) => !tabs.has(TAB_OF[control])));
    setApplied((all) => all.filter((control) => !tabs.has(TAB_OF[control])));
    if (dropped.length > 0) setOffer((was) => ({ ...was, values: Object.fromEntries(Object.entries(was.values).filter(([control]) => !dropped.includes(control as Control))) }));
    if (staged.length === 0) return;
    for (const control of staged) againQueued.current.add(control);
    setApplying(staged);
    stage(next);
    flush();
  }, [stage, flush, setPreset, setAsk, select, reset, setOffer]);

  // Empty while a lost save carried no control: the notice then shows on whichever tab is open.
  const notSavedControls = useMemo(
    () => (unconfirmed && unconfirmedControls.length === 0 ? [] : [...new Set([...failed, ...unconfirmedControls])]),
    [failed, unconfirmed, unconfirmedControls]);
  const offeredList = useMemo(() => Object.keys(offer.values) as Control[], [offer]);
  const value = useMemo<Api>(() => ({
    available: hasPreferences,
    notifications,
    sidebarCollapsed,
    theme,
    textSize,
    change,
    notSavedSettings: failed.some((control) => control !== "model"),
    notSavedModel: failed.includes("model"),
    notSavedStale: stale,
    notSavedUnconfirmed: unconfirmed,
    notSavedControls,
    failedControls: failed,
    unconfirmedControls,
    offered: offeredList,
    applying,
    gone,
    applied: appliedAgain,
    canApplyAgain,
    applyAgain,
    modelGone: (preferences?.modelReset === true && !modelPicked) || modelDropped,
    firstRun: (preferences?.firstRun === true && !seen) || replaying,
    markSeen,
    replaying,
    replay,
    opener,
  }), [hasPreferences, notifications, sidebarCollapsed, theme, textSize, preferences?.modelReset, preferences?.firstRun, change, failed, stale, unconfirmed, notSavedControls, unconfirmedControls, offeredList, applying, gone, appliedAgain, canApplyAgain, applyAgain, modelPicked, modelDropped, seen, markSeen, replaying, replay, opener]);
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

/** A re-apply ended (any way): its controls leave the offer and are no longer applying (#404). */
function finishAgain(controls: readonly Control[], setOffer: (update: (was: Offer) => Offer) => void, setApplying: (update: (was: readonly Control[]) => readonly Control[]) => void) {
  if (controls.length === 0) return;
  setOffer((was) => ({ ...was, values: Object.fromEntries(Object.entries(was.values).filter(([control]) => !controls.includes(control as Control))) }));
  setApplying((all) => all.filter((control) => !controls.includes(control)));
}

// ---- One authority for the notices about saved settings (#404) ----

/** Settings tab the controls live on, or "all" for a surface that is not per tab (the strip, the announcement). */
export type NoticeScope = "all" | "ai" | "safety" | "display";
export type NoticeKind = "gone" | "offered" | "unconfirmed" | "failed" | "applied";
/**
 * One independent notice, about its own controls only. `controls` is empty for a notice that is not tied to a control (it then
 * belongs to every scope). `key` is its i18n text; an offered notice is `busy` while its re-apply waits for the result.
 */
export type Notice = { kind: NoticeKind; controls: readonly Control[]; key: string; busy: boolean };
type NoticeSource = Pick<Api, "notSavedSettings" | "notSavedModel" | "notSavedStale" | "notSavedUnconfirmed" | "notSavedControls" | "failedControls" | "unconfirmedControls" | "offered" | "applying" | "gone" | "applied">;

/**
 * Every notice that applies to `scope`, in reading order: gone, offered, unconfirmed, failed, applied. Pure. A notice is scoped to its
 * own controls and is never hidden by another kind: a lost result (#393) is always its own notice, a refused re-apply hides nothing
 * that is still offered, and a control's notice never appears in another tab's scope.
 */
export function noticesFor(source: NoticeSource, scope: NoticeScope): Notice[] {
  const inScope = (control: Control) => scope === "all" || TAB_OF[control] === scope;
  const out: Notice[] = [];
  const gone = (source.gone ?? []).filter(inScope);
  if (gone.length > 0) out.push({ kind: "gone", controls: gone, key: "settings.stale_gone", busy: false });
  const offeredAll = source.offered ?? [];
  const offered = offeredAll.filter(inScope);
  if (offered.length > 0) out.push({ kind: "offered", controls: offered, key: "settings.stale", busy: (source.applying ?? []).some((control) => offered.includes(control)) });
  const lost = source.unconfirmedControls ?? (source.notSavedUnconfirmed ? source.notSavedControls ?? [] : []);
  if (source.notSavedUnconfirmed === true) {
    const here = lost.filter(inScope);
    if (lost.length === 0 || here.length > 0) out.push({ kind: "unconfirmed", controls: here, key: "settings.unconfirmed", busy: false });
  }
  if (source.notSavedSettings || source.notSavedModel) {
    const raw = source.failedControls ?? source.notSavedControls ?? [];
    // A control has one newest outcome: a lost result for it replaces its earlier failure (the provider keeps the lists apart; this is the same rule for any source).
    const failedAll = raw.filter((control) => !lost.includes(control));
    // A failed control that has its own offer or refusal is said by that notice, not twice.
    const plain = failedAll.filter((control) => !offeredAll.includes(control) && !(source.gone ?? []).includes(control));
    const here = plain.filter(inScope);
    if (raw.length === 0 || here.length > 0) out.push({ kind: "failed", controls: here, key: source.notSavedStale ? "settings.stale" : "settings.not_saved", busy: false });
  }
  const applied = (source.applied ?? []).filter(inScope);
  if (applied.length > 0) out.push({ kind: "applied", controls: applied, key: "settings.applied", busy: false });
  return out;
}
