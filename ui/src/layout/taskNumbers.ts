import { useCallback, useRef } from "react";
import type { TaskId } from "../bridge/management";

/**
 * A task keeps the number it was first shown with for as long as the app runs (#368): closing "Task 1" never turns "Task 2"
 * into "Task 1", and a number is never handed out twice, so a closed row in Earlier chats cannot clash with an open task.
 *
 * Numbers are given during render, in list order, by task id. That is idempotent (a second render of the same list, as in
 * StrictMode, sees every id already numbered). A render React throws away may leave a gap in the numbers: acceptable.
 * Entries are never deleted, by design: that is what keeps a number from being reused. An unknown id answers 0.
 */
export function useTaskNumbers(tasks: readonly { task: TaskId }[]): (id: TaskId) => number {
  const state = useRef<{ next: number; ids: Map<TaskId, number> }>({ next: 1, ids: new Map() });
  const { ids } = state.current;
  for (const { task } of tasks) {
    if (!ids.has(task)) ids.set(task, state.current.next++);
  }
  // Stable: the map it reads is the same object for the life of the component, so it can sit in a dependency list.
  return useCallback((id) => ids.get(id) ?? 0, [ids]);
}
