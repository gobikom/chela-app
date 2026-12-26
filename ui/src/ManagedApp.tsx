import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { desktopInvoke } from "./bridge/desktop";
import { connectManager, type ManagementState } from "./bridge/manager-client";
import { restoreToken } from "./bridge/session-token";
import { AppShell, TaskView, useSidebarMemory } from "./layout/AppShell";
import { ManagedDeck } from "./layout/ManagedDeck";
import { ModelCatalogProvider } from "./layout/model-choice";
import { Palette } from "./layout/Palette";
import { PreferencesProvider, usePreferences } from "./layout/preferences";
import { PreferenceSaveNotice } from "./layout/SaveNotice";
import { PrefsResetNotice } from "./layout/PrefsResetNotice";
import { SafetyModeProvider } from "./layout/safety";
import { SetupCheckContext } from "./layout/SetupCheck";
import { Button } from "./ui/Button";

type Props = {
  token: string | null;
  open?: (url: string, protocols: string[]) => WebSocket;
  /** Where a page without a token asks for one (the desktop host). Tests only. */
  restore?: () => Promise<string | null>;
};
type Manager = ReturnType<typeof connectManager>;
const inline = (outcome: string) => outcome.startsWith("folder_") || outcome === "model_not_offered";

type Session = { kind: "asking" } | { kind: "none" } | { kind: "token"; token: string };

/**
 * The token the session uses. A reloaded desktop page has none (it was removed from the address bar, #487): it asks the host once, and the answer
 * lives in this component's memory only. Plain web never asks. `asking`: the first answer is not in yet.
 */
function useSession(given: string | null, restore: () => Promise<string | null>): Session {
  const asks = given === null && desktopInvoke() !== undefined;
  const [restored, setRestored] = useState<{ token: string | null } | null>(null);
  useEffect(() => {
    if (!asks) return;
    let live = true;
    void restore().then((token) => { if (live) setRestored({ token }); });
    return () => { live = false; };
  }, [asks, restore]);
  if (given !== null) return { kind: "token", token: given };
  if (!asks) return { kind: "none" };
  if (restored === null) return { kind: "asking" };
  return restored.token === null ? { kind: "none" } : { kind: "token", token: restored.token };
}

export function ManagedApp({ token: given, open, restore = restoreToken }: Props) {
  const { t } = useTranslation();
  const session = useSession(given, restore);
  return (
    <AppShell palette={session.kind === "token" ? null : undefined}>
      {session.kind === "token" ? <ManagedSession key={session.token} token={session.token} open={open} />
        : <>
          <TaskView>
            {session.kind === "asking"
              ? <p role="status" className="p-4 text-sm text-muted">{t("tabs.manager.connecting")}</p>
              : <p className="p-4 text-sm text-warn">{t("status.no_token")}</p>}
          </TaskView>
        </>}
    </AppShell>
  );
}

/** Hands the sidebar the host's remembered collapse state; where the host cannot save one, the choice lasts for the session. */
function SidebarMemory() {
  const preferences = usePreferences();
  const available = preferences?.available === true;
  const saved = preferences?.sidebarCollapsed ?? null;
  const change = preferences?.change;
  const remember = useCallback((collapsed: boolean) => change?.({ sidebarCollapsed: collapsed }), [change]);
  useSidebarMemory(available ? { saved, save: remember } : null);
  return null;
}

function ManagedSession({ token, open }: Props & { token: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<ManagementState>({ tasks: [], status: "connecting", inFlight: false, saving: false, outcome: null, fault: null, startupFailures: [], recentFolders: [], sandboxChoice: false, models: [], defaultModel: null, firstSnapshotPending: true });
  const [manager, setManager] = useState<Manager | null>(null);
  const status = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const connected = connectManager({ token, open, update: setState });
    setManager(connected);
    return () => connected.close();
  }, [token, open]);

  const alarm = state.status === "failed" || state.fault !== null
    || (state.outcome !== null && state.outcome !== "accepted" && !inline(state.outcome));
  // Connected and nothing wrong: the line stays for screen readers only, so the page matches v6 (no status strip).
  const quiet = state.status === "ready" && state.fault === null && !alarm;
  const notice = (
    <>
      <p ref={status} role="status" tabIndex={-1} className={quiet ? "sr-only" : `shrink-0 px-5 py-1.5 text-13 ${alarm ? "text-warn" : "text-muted"}`}>
        {[
          t(`tabs.manager.${state.status}`),
          state.fault === "protocol" && t("tabs.manager.protocol"),
          // Folder and model refusals are explained inline in the New task dialog, so the status line stays out of it.
          state.outcome && state.outcome !== "accepted" && !inline(state.outcome) && t(`tabs.manager.${state.outcome}`),
        ].filter(Boolean).join(" ")}
      </p>
      <PreferenceSaveNotice />
      <PrefsResetNotice />
      {state.status === "failed" && (
        <div className="shrink-0 px-5 pb-1">
          <Button variant="secondary" onClick={() => {
            status.current?.focus();
            manager?.retry();
          }}>{t("status.retry")}</Button>
        </div>
      )}
    </>
  );

  return (
    <SetupCheckContext.Provider value={{ setupCheck: state.setupCheck, status: state.status, firstSnapshotPending: state.firstSnapshotPending }}>
    <SafetyModeProvider mode={state.sandboxChoice ? "choose" : "unavailable"}>
    <ModelCatalogProvider models={state.models} defaultModel={state.defaultModel}>
    <PreferencesProvider
      preferences={state.preferences}
      connected={state.status === "ready"}
      inFlight={state.inFlight}
      saving={state.saving}
      savingBots={state.savingBots}
      outcome={state.preferenceOutcome}
      revision={state.preferencesRevision}
      snapshotSeq={state.snapshotSeq}
      preferencesUnknownAt={state.preferencesUnknownAt}
      preferencesResultAt={state.preferencesResultAt}
      save={(preferences, base) => manager?.savePreferences(preferences, base) ?? "offline"}
    >
    <SidebarMemory />
    <ManagedDeck
        tasks={state.tasks}
        token={token}
        open={open}
        connected={state.status === "ready"}
        link={state.status}
        retry={() => manager?.retry()}
        inFlight={state.inFlight}
        saving={state.saving}
        startupFailures={state.startupFailures}
        pendingClose={state.pendingClose}
        acceptedCloses={state.acceptedCloses}
        outcome={state.outcome}
        recentFolders={state.recentFolders}
        bots={state.bots ?? null}
        savingBots={state.savingBots}
        botsOutcome={state.botsOutcome}
        botsRevision={state.botsRevision}
        snapshotSeq={state.snapshotSeq}
        botsUnknownAt={state.botsUnknownAt}
        saveBots={(bots, base) => manager?.saveBots(bots, base) ?? "offline"}
        create={(options) => manager?.create(options) ?? false}
        close={(task) => { manager?.closeTask(task); }}
        notice={notice}
      />
    {/* Like Settings, the managed palette needs the session's preferences and model catalog. */}
    <Palette />
    </PreferencesProvider>
    </ModelCatalogProvider>
    </SafetyModeProvider>
    </SetupCheckContext.Provider>
  );
}
