import { useSafetyChoice } from "../safety";
import { useJobLists } from "./provider";

/**
 * Why no list can be started or continued now, as the key of the line that says so; null when one can. Either chela cannot be
 * told to run no commands (too old), or Safety is Read only, saved or picked in this window, which `orchestrate` would not follow.
 */
export function useBlocked(): "jobs.problem.old_chela" | "jobs.unavailable.read_only" | null {
  const { availability } = useJobLists();
  const { preset, allowAll } = useSafetyChoice();
  if (availability === "old_chela") return "jobs.problem.old_chela";
  return availability === "read_only" || (!allowAll && preset === "read-only") ? "jobs.unavailable.read_only" : null;
}
