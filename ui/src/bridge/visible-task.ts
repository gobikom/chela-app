import { useContext, useSyncExternalStore } from "react";
import { OwnerContext } from "./owner";

const never = () => () => {};

/**
 * The visible task's facts, read without requiring an owner: the managed deck has none while no task is open.
 * Both reads return values the store keeps stable between changes.
 */
export function useVisibleTask() {
  const store = useContext(OwnerContext);
  const subscribe = store ? store.subscribe : never;
  const info = useSyncExternalStore(subscribe, () => store?.getState().taskInfo ?? null, () => null);
  const failure = useSyncExternalStore(subscribe, () => store?.getState().failure ?? null, () => null);
  return { info, failure };
}
