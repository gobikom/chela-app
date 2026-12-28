import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { jobListsStatus, type Availability, type Helper } from "../../bridge/job-lists";
import { useJobListsSlot } from "../AppShell";

/** The unsent "New job list" form, kept while the window is open so leaving the screen loses nothing. Memory only. */
export type Draft = { name: string; folder: string | null; helper: Helper; model: string | null; jobs: string[]; atOnce: 1 | 2 | 4 };
export const EMPTY_DRAFT: Draft = { name: "", folder: null, helper: "general", model: null, jobs: [], atOnce: 1 };

export type View = { kind: "lists" } | { kind: "create" } | { kind: "detail"; id: string };

type JobLists = {
  availability: Availability;
  /** Asks the host again (chela, or the saved Safety, may have changed). */
  refresh: () => void;
  recentFolders: string[];
  draft: MutableRefObject<Draft>;
  view: View;
  /** True once the person has moved between views: the next view then takes focus on its heading. */
  moved: boolean;
  go: (view: View) => void;
};

const Context = createContext<JobLists>({
  availability: "unsupported", refresh: () => {}, recentFolders: [], draft: { current: EMPTY_DRAFT },
  view: { kind: "lists" }, moved: false, go: () => {},
});
export const useJobLists = () => useContext(Context);

/**
 * The sidebar offers Job lists where there is a chela to run them on this computer. Read only, or a chela that is too old, keeps
 * the screen (and the lists there are) and says why nothing starts.
 */
export const offered = (availability: Availability) => availability === "ready" || availability === "read_only" || availability === "old_chela";

/** `safety` is the saved level: a change asks the host again. */
export function JobListsProvider({ recentFolders, connected, safety, children }: {
  recentFolders: string[]; connected: boolean; safety: string | null; children: ReactNode;
}) {
  const [availability, setAvailability] = useState<Availability>("unsupported");
  const [{ view, moved }, setShown] = useState<{ view: View; moved: boolean }>({ view: { kind: "lists" }, moved: false });
  const draft = useRef<Draft>(EMPTY_DRAFT);
  const alive = useRef(true);
  const asked = useRef(0);
  const refresh = useCallback(() => {
    const mine = ++asked.current;
    void jobListsStatus().then((next) => { if (alive.current && mine === asked.current) setAvailability(next); });
  }, []);
  useEffect(() => {
    alive.current = true;
    if (connected) refresh();
    return () => { alive.current = false; };
  }, [connected, safety, refresh]);
  useJobListsSlot(offered(availability));
  const go = useCallback((next: View) => setShown({ view: next, moved: true }), []);
  const value = useMemo(() => ({ availability, refresh, recentFolders, draft, view, moved, go }), [availability, refresh, recentFolders, view, moved, go]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
