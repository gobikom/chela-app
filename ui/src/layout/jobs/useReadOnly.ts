import { useSafetyChoice } from "../safety";
import { useJobLists } from "./provider";

/** Safety is Read only, saved or picked in this window: `orchestrate` would not follow it, so nothing is started. */
export function useReadOnly(): boolean {
  const { availability } = useJobLists();
  const { preset, allowAll } = useSafetyChoice();
  return availability === "read_only" || (!allowAll && preset === "read-only");
}
