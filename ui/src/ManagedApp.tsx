import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { connectManager, type ManagementState } from "./bridge/manager-client";
import { LanguageSwitch } from "./layout/LanguageSwitch";
import { ManagedDeck } from "./layout/ManagedDeck";

type Props = {
  token: string | null;
  open?: (url: string, protocols: string[]) => WebSocket;
};
type Manager = ReturnType<typeof connectManager>;

export function ManagedApp({ token, open }: Props) {
  const { t } = useTranslation();
  const [state, setState] = useState<ManagementState>({ tasks: [], status: "connecting", inFlight: false, outcome: null, startupFailure: null });
  const [manager, setManager] = useState<Manager | null>(null);

  useEffect(() => {
    if (!token) return;
    const connected = connectManager({ token, open, update: setState });
    setManager(connected);
    return () => { connected.close(); setManager(null); };
  }, [token, open]);

  return (
    <div className="flex h-screen flex-col">
      <header className="flex justify-end border-b border-line bg-panel">
        <LanguageSwitch />
      </header>
      {!token ? <p className="p-4 text-sm text-warn">{t("status.no_token")}</p> : (
        <>
          {state.status !== "ready" && <p role="status">{t(`tabs.manager.${state.status}`)}</p>}
          {state.status === "failed" && (
            <button type="button" onClick={() => manager?.retry()}>{t("status.retry")}</button>
          )}
          {(state.outcome === "unknown" || state.outcome === "denied" ||
            state.outcome === "busy" || state.outcome === "invalid") && (
            <p role="status">{t(`tabs.manager.${state.outcome}`)}</p>
          )}
          {state.startupFailure && <p role="status">{t("tabs.phase.failed")}</p>}
          <ManagedDeck
            tasks={state.tasks}
            token={token}
            open={open}
            connected={state.status === "ready" && !state.inFlight}
            creating={state.inFlight}
            create={() => { manager?.create(); }}
            close={(task) => { manager?.closeTask(task); }}
          />
        </>
      )}
    </div>
  );
}
