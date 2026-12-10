import { useSyncExternalStore } from "react";

const subscribe = (notify: () => void) => {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
  };
};

/**
 * Whether the browser says this computer has a network connection (`navigator.onLine` plus the `online` / `offline`
 * events). It only reports "no connection"; "online" does not prove the AI service is reachable, so nothing says that.
 */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine, () => true);
}
