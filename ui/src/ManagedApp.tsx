import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { connectManager, type ManagementState } from "./bridge/manager-client";
import { AppShell, STRIP, TaskView } from "./layout/AppShell";
import { ManagedDeck } from "./layout/ManagedDeck";
import { SafetyModeProvider } from "./layout/safety";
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
          <div className={STRIP} />
          <TaskView><p className="p-4 text-sm text-warn">{t("status.no_token")}</p></TaskView>
        </>}
    </AppShell>
  );
}

function ManagedSession({ token, open }: Props & { token: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<ManagementState>({ tasks: [], status: "connecting", inFlight: false, outcome: null, fault: null, startupFailures: [], recentFolders: [], sandboxChoice: false });
  const [manager, setManager] = useState<Manager | null>(null);
  const status = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const connected = connectManager({ token, open, update: setState });
    setManager(connected);
    return () => connected.close();
  }, [token, open]);

  const alarm = state.status === "failed" || state.fault !== null
    || (state.outcome !== null && state.outcome !== "accepted" && !state.outcome.startsWith("folder_"));
  const notice = (
    <>
      <p ref={status} role="status" tabIndex={-1} className={`px-3 py-1 text-sm ${alarm ? "text-warn" : "text-muted"}`}>
        {[
          t(`tabs.manager.${state.status}`),
          state.fault === "protocol" && t("tabs.manager.protocol"),
          // Folder refusals are explained inline in the New task dialog, so the status line stays out of it.
          state.outcome && state.outcome !== "accepted" && !state.outcome.startsWith("folder_") && t(`tabs.manager.${state.outcome}`),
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
    <SafetyModeProvider mode={state.sandboxChoice ? "choose" : "unavailable"}>
    <ManagedDeck
        tasks={state.tasks}
        token={token}
        open={open}
        connected={state.status === "ready"}
        inFlight={state.inFlight}
        startupFailures={state.startupFailures}
        pendingClose={state.pendingClose}
        acceptedCloses={state.acceptedCloses}
        outcome={state.outcome}
        recentFolders={state.recentFolders}
        create={(options) => manager?.create(options) ?? false}
        close={(task) => { manager?.closeTask(task); }}
        notice={notice}
      />
    </SafetyModeProvider>
  );
}
