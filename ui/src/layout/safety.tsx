import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import type { SandboxPreset } from "../protocol";

/**
 * The presets a person may choose. Full access is deliberately not offered: on a signed-in Mac chela denies
 * every command under `danger-full-access`, so the option would promise what it cannot do. A task started
 * with it some other way still shows its own label (`safety.short.danger-full-access`).
 */
export const SAFETY_CHOICES = ["read-only", "workspace-write"] as const satisfies readonly SandboxPreset[];
export type SafetyChoice = (typeof SAFETY_CHOICES)[number];
/** The recommended level, and the one every launch starts on. */
export const DEFAULT_SAFETY: SafetyChoice = "workspace-write";

/**
 * Who decides the level on this screen: `choose` (managed mode on a host that supports presets), `fixed`
 * (the single-task page: the preset was set when the task started) or `unavailable` (the host passes none).
 */
export type SafetyMode = "choose" | "fixed" | "unavailable";

type Choice = {
  preset: SafetyChoice;
  setPreset: (preset: SafetyChoice) => void;
  /** "Ask before running commands" for new tasks. Off until turned on; `null` until the person or the saved choice says. */
  ask: boolean | null;
  setAsk: (ask: boolean) => void;
  /**
   * "Allow all" picked for the next task. It is not a `preset`: the saved level stays in `preset` underneath, so nothing
   * here can ever be written to preferences, and a task start puts the composer back by clearing this.
   */
  allowAll: boolean;
  setAllowAll: (allowAll: boolean) => void;
  /** Settings asked for Home's Safety menu (to pick "Allow all" there). `menuShown` puts the request away. */
  menuAsked: boolean;
  askForMenu: () => void;
  menuShown: () => void;
};
const ChoiceContext = createContext<Choice>({ preset: DEFAULT_SAFETY, setPreset: () => {}, ask: null, setAsk: () => {}, allowAll: false, setAllowAll: () => {}, menuAsked: false, askForMenu: () => {}, menuShown: () => {} });
/** Whether the host's chela can ask; `undefined` when the host has not said (the switch is then not shown). */
const AskContext = createContext<boolean | undefined>(undefined);
const ModeContext = createContext<SafetyMode>("unavailable");

/** Session-only choice for NEW tasks. It resets on reload, which fails toward the recommended level. */
export function SafetyProvider({ children }: { children: ReactNode }) {
  const [preset, setPreset] = useState<SafetyChoice>(DEFAULT_SAFETY);
  const [ask, setAsk] = useState<boolean | null>(null);
  const [allowAll, setAllowAll] = useState(false);
  const [menuAsked, setMenuAsked] = useState(false);
  const askForMenu = useCallback(() => setMenuAsked(true), []);
  const menuShown = useCallback(() => setMenuAsked(false), []);
  return <ChoiceContext.Provider value={{ preset, setPreset, ask, setAsk, allowAll, setAllowAll, menuAsked, askForMenu, menuShown }}>{children}</ChoiceContext.Provider>;
}

export function SafetyModeProvider({ mode, askAvailable, children }: { mode: SafetyMode; askAvailable?: boolean; children: ReactNode }) {
  return <ModeContext.Provider value={mode}><AskContext.Provider value={askAvailable}>{children}</AskContext.Provider></ModeContext.Provider>;
}

export const useSafetyChoice = () => useContext(ChoiceContext);
export const useSafetyMode = () => useContext(ModeContext);
export const useAskAvailable = () => useContext(AskContext);
