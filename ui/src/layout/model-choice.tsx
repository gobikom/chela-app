import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { OfferedModel } from "../bridge/management";

/** What the bridge offers a new task (managed mode only; the single-task page has no catalog). */
type Catalog = { models: OfferedModel[]; defaultModel: string | null };

const CatalogContext = createContext<Catalog | null>(null);
const ChoiceContext = createContext<{ choice: string | null; setChoice: (id: string | null) => void }>({
  choice: null, setChoice: () => {},
});

/** The models the bridge listed in its last snapshot. Absent (null) outside managed mode. */
export function ModelCatalogProvider({ models, defaultModel, children }: Catalog & { children: ReactNode }) {
  const value = useMemo(() => ({ models, defaultModel }), [models, defaultModel]);
  return (
    <CatalogContext.Provider value={value}>
      <StaleChoice />
      {children}
    </CatalogContext.Provider>
  );
}

/** Drops a choice the catalog no longer offers, so it cannot come back if the model is listed again later. */
function StaleChoice() {
  const catalog = useContext(CatalogContext);
  const { choice, setChoice } = useContext(ChoiceContext);
  const stale = choice !== null && catalog !== null && !catalog.models.some((m) => m.id === choice);
  useEffect(() => {
    if (stale) setChoice(null);
  }, [stale, setChoice]);
  return null;
}

/** Session-only choice for NEW tasks (like Safety). `null` means the default; it resets on reload. */
export function ModelChoiceProvider({ children }: { children: ReactNode }) {
  const [choice, setChoice] = useState<string | null>(null);
  const value = useMemo(() => ({ choice, setChoice }), [choice]);
  return <ChoiceContext.Provider value={value}>{children}</ChoiceContext.Provider>;
}

export type ModelChoice = {
  /** Managed mode: the bridge may offer models. False on the single-task page. */
  managed: boolean;
  models: OfferedModel[];
  defaultModel: string | null;
  /** Two or more models: a new task may choose. */
  canChoose: boolean;
  /** The model the next new task gets: the choice while it is still offered, else the default. */
  selected: OfferedModel | null;
  select: (id: string) => void;
  /** Back to the default (the bridge refused the chosen model). */
  reset: () => void;
  /** The id to send in `create`, only when it differs from the default (old creates stay byte-identical). */
  sendId: string | null;
};

export function useModelChoice(): ModelChoice {
  const catalog = useContext(CatalogContext);
  const { choice, setChoice } = useContext(ChoiceContext);
  const models = catalog?.models ?? [];
  const defaultModel = catalog?.defaultModel ?? null;
  const canChoose = models.length >= 2;
  const selected = models.find((m) => m.id === choice) ?? models[0] ?? null;
  const reset = useCallback(() => setChoice(null), [setChoice]);
  return {
    managed: catalog !== null, models, defaultModel, canChoose, selected, select: setChoice, reset,
    sendId: canChoose && selected !== null && selected.id !== defaultModel ? selected.id : null,
  };
}

/** The id without its route prefix: "chatgpt-codex/gpt-6.2" shows as "gpt-6.2". The full id belongs in `title`. */
export function modelLabel(id: string): string {
  return id.replace(/^(agent|chatgpt-codex|grok-sub|opencode)\//, "");
}
