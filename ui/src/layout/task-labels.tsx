import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { TaskId } from "../bridge/management";
import { unsafeName } from "./drawable";
import type { TabState, TaskReport } from "./TaskStatus";

export type TaskLabel = { /** undefined: never named here; null: explicitly reset. */ name?: string | null; pinned: boolean; hidden: boolean };
type Labels = Partial<Record<TaskId, TaskLabel>>;
const EMPTY: TaskLabel = { pinned: false, hidden: false };
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function nameLength(name: string): number {
  return [...segmenter.segment(name)].length;
}

export function checkName(raw: string): { ok: true; name: string | null } | { ok: false; reason: "unsafe" | "too_long" } {
  const name = raw.trim();
  // Ordinary padding can be removed, but trim must not silently swallow a line separator or invisible character.
  if (raw.replace(/^ +| +$/g, "") !== name) return { ok: false, reason: "unsafe" };
  if (name === "") return { ok: true, name: null };
  if (nameLength(name) > 60) return { ok: false, reason: "too_long" };
  const normalized = name.normalize("NFC");
  if (unsafeName(name) || unsafeName(normalized)) return { ok: false, reason: "unsafe" };
  return { ok: true, name: normalized };
}

export function orderTasks<T extends { task: TaskId }>(list: readonly T[], labels: Labels): T[] {
  return [...list].sort((a, b) => Number(!!labels[b.task]?.pinned) - Number(!!labels[a.task]?.pinned));
}

export function hideable(state: TabState | undefined): boolean {
  return state === "done" || state === "blocked";
}

type Store = { labels: Labels; update: (id: TaskId, patch: Partial<TaskLabel>) => void };
const Context = createContext<Store>({ labels: {}, update: () => {} });

export function TaskLabelsProvider({ ids, reports, children }: {
  ids: readonly TaskId[]; reports: Partial<Record<TaskId, Pick<TaskReport, "state">>>; children: ReactNode;
}) {
  const [stored, setStored] = useState<Labels>({});
  // Reconcile before drawing as well as in storage: a task needing attention must not disappear for a render.
  const labels = useMemo(() => {
    let next = stored;
    for (const id of Object.keys(stored) as TaskId[]) {
      if (!ids.includes(id)) {
        if (next === stored) next = { ...stored };
        delete next[id];
      } else if (stored[id]?.hidden && !hideable(reports[id]?.state)) {
        if (next === stored) next = { ...stored };
        next[id] = { ...stored[id], hidden: false };
      }
    }
    return next;
  }, [ids, reports, stored]);
  useEffect(() => {
    if (labels !== stored) setStored((current) => current === stored ? labels : current);
  }, [labels, stored]);
  const value = useMemo<Store>(() => ({
    labels,
    update: (id, patch) => {
      if (!ids.includes(id) || (patch.hidden && !hideable(reports[id]?.state))) return;
      setStored((current) => ({ ...current, [id]: { ...EMPTY, ...labels[id], ...patch } }));
    },
  }), [ids, labels, reports]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useTaskLabels(): Store {
  return useContext(Context);
}
