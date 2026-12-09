import { createContext, useContext, useState, type ReactNode } from "react";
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

const ChoiceContext = createContext<{ preset: SafetyChoice; setPreset: (preset: SafetyChoice) => void }>({
  preset: DEFAULT_SAFETY, setPreset: () => {},
});
const ModeContext = createContext<SafetyMode>("unavailable");

/** Session-only choice for NEW tasks. It resets on reload, which fails toward the recommended level. */
export function SafetyProvider({ children }: { children: ReactNode }) {
  const [preset, setPreset] = useState<SafetyChoice>(DEFAULT_SAFETY);
  return <ChoiceContext.Provider value={{ preset, setPreset }}>{children}</ChoiceContext.Provider>;
}

export function SafetyModeProvider({ mode, children }: { mode: SafetyMode; children: ReactNode }) {
  return <ModeContext.Provider value={mode}>{children}</ModeContext.Provider>;
}

export const useSafetyChoice = () => useContext(ChoiceContext);
export const useSafetyMode = () => useContext(ModeContext);
