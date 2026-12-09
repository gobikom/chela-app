import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { connectManager, type ManagementState } from "./bridge/manager-client";
import { AppShell, STRIP } from "./layout/AppShell";
import { LanguageSwitch } from "./layout/LanguageSwitch";
import { ManagedDeck } from "./layout/ManagedDeck";
import { Button } from "./ui/Button";

type Props = {
  token: string | null;
  open?: (url: string, protocols: string[]) => WebSocket;
};
type Manager = ReturnType<typeof connectManager>;

export function ManagedApp({ token, open }: Props) {
  const { t } = useTranslation();
  return (
    <AppShell>
      {token ? <ManagedSession key={token} token={token} open={open} />
        : <>
          <div className={STRIP}><span className="flex-1" /><LanguageSwitch /></div>
          <p className="p-4 text-sm text-warn">{t("status.no_token")}</p>
        </>}
    </AppShell>
  );
}

function ManagedSession({ token, open }: Props & { token: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<ManagementState>({ tasks: [], status: "connecting", inFlight: false, outcome: null, fault: null, startupFailures: [] });
  const [manager, setManager] = useState<Manager | null>(null);
  const status = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const connected = connectManager({ token, open, update: setState });
    setManager(connected);
    return () => connected.close();
  }, [token, open]);

  const alarm = state.status === "failed" || state.fault !== null || (state.outcome !== null && state.outcome !== "accepted");
  const notice = (
    <>
      <p ref={status} role="status" tabIndex={-1} className={`px-3 py-1 text-sm ${alarm ? "text-warn" : "text-muted"}`}>
        {[
          t(`tabs.manager.${state.status}`),
          state.fault === "protocol" && t("tabs.manager.protocol"),
          state.outcome && state.outcome !== "accepted" && t(`tabs.manager.${state.outcome}`),
        ].filter(Boolean).join(" ")}
      </p>
      {state.status === "failed" && (
        <div className="px-3 pb-1">
          <Button variant="ghost" onClick={() => {
            status.current?.focus();
            manager?.retry();
          }}>{t("status.retry")}</Button>
        </div>
      )}
    </>
  );

  return (
    <ManagedDeck
        tasks={state.tasks}
        token={token}
        open={open}
        connected={state.status === "ready"}
        inFlight={state.inFlight}
        startupFailures={state.startupFailures}
        pendingClose={state.pendingClose}
        acceptedCloses={state.acceptedCloses}
        create={() => { manager?.create(); }}
        close={(task) => { manager?.closeTask(task); }}
        end={<LanguageSwitch />}
        notice={notice}
      />
  );
}
