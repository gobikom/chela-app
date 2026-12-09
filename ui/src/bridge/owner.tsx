import { createContext, useContext, type ReactNode } from "react";
import { useStore } from "zustand";
import type { State, TaskStore } from "./store";

export const OwnerContext = createContext<TaskStore | null>(null);

/** Gives one task's views their store. A view outside any owner is a bug, never a silent default. */
export function TaskOwner({ store, children }: { store: TaskStore; children: ReactNode }) {
  return <OwnerContext.Provider value={store}>{children}</OwnerContext.Provider>;
}

/** The mounted owner's store, for reads outside a render (a failed send, an interrupt). */
export function useOwnerStore(): TaskStore {
  const store = useContext(OwnerContext);
  if (store === null) throw new Error("no task owner: render inside <TaskOwner>");
  return store;
}

/** Subscribe to the mounted owner's store. */
export function useOwner<T>(select: (state: State) => T): T {
  return useStore(useOwnerStore(), select);
}
