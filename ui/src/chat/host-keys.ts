import { useEffect, useState } from "react";
import { hostKeysKnown, hostManagesKeys } from "../bridge/ai-services";

/** "The host manages keys": the one per-window capability answer (no auth probe), `false` until the host has said so. */
export function useHostKeys(): boolean {
  const [keys, setKeys] = useState<boolean>(hostKeysKnown() ?? false);
  useEffect(() => {
    let alive = true;
    void hostManagesKeys().then((yes) => { if (alive) setKeys(yes); });
    return () => { alive = false; };
  }, []);
  return keys;
}
