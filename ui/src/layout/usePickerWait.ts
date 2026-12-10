import { useCallback, useEffect, useState } from "react";
import { pickerWait } from "../bridge/desktop";

/**
 * True while the folder picker cannot open again yet (#242). `recheck()` after each pick: the
 * button is disabled, with the fixed reason, until the cooldown ends, then enabled by a timer.
 */
export function usePickerWait(): [boolean, () => void] {
  const [left, setLeft] = useState(() => pickerWait());
  const recheck = useCallback(() => setLeft(pickerWait()), []);
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(recheck, left + 10);
    return () => clearTimeout(timer);
  }, [left, recheck]);
  return [left > 0, recheck];
}
