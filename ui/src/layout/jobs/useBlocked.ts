import { useSafetyChoice } from "../safety";
import { useJobLists } from "./provider";

/**
 * Why no list can be started or continued now, as the key of the line that says so; null when one can. chela is missing, or cannot be
 * told to run no commands (too old), or Safety is Read only, saved or picked in this window, which `orchestrate` would not follow.
 */
export function useBlocked(): "jobs.problem.no_chela" | "jobs.problem.old_chela" | "jobs.unavailable.read_only" | null {
  const { availability } = useJobLists();
  const { preset, allowAll } = useSafetyChoice();
  if (availability === "no_chela") return "jobs.problem.no_chela";
  if (availability === "old_chela") return "jobs.problem.old_chela";
  return availability === "read_only" || (!allowAll && preset === "read-only") ? "jobs.unavailable.read_only" : null;
}
