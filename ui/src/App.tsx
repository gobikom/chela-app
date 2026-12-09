import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { connect, type Client } from "./bridge/client";
import { TaskOwner } from "./bridge/owner";
import { createTaskStore, type TaskStore } from "./bridge/store";
import { Chat } from "./chat/Chat";
import { AppShell, STRIP, TaskView, useSection } from "./layout/AppShell";
import { FolderBar } from "./layout/FolderBar";
import { SafetyModeProvider } from "./layout/safety";
import { CLI_PANEL, CLI_TAB, TaskTabs } from "./layout/TaskTabs";
import { Workspace } from "./layout/Workspace";

type Props = { store?: TaskStore; token: string | null; open?: (url: string, protocols: string[]) => WebSocket };

export function App({ store: given, token, open }: Props) {
  const { t } = useTranslation();
  // The one visible task: its store lives for the whole mounted app, apart from its socket (a token change redials).
  const [store] = useState(() => given ?? createTaskStore());
  const [client, setClient] = useState<Client | null>(null);
  const missing = token === null || token === "";
  useEffect(() => {
    if (missing) return;
    const live = connect({ store, token, socket: open });
    setClient(live);
    return () => {
      live.close();
      setClient(null);
    };
  }, [store, token, open, missing]);

  return (
    <TaskOwner store={store}>
      <AppShell>
        <SafetyModeProvider mode="fixed">
        <div className={STRIP}>
          <BackToTask />
          <FolderBar />
        </div>
        <TaskView panel={{ id: CLI_PANEL, labelledBy: CLI_TAB }}
          className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] max-[720px]:grid-cols-1 max-[720px]:grid-rows-[minmax(18rem,3fr)_minmax(12rem,2fr)] max-[720px]:overflow-y-auto">
          <section className="min-h-0">{client && <Chat client={client} />}
            {missing && <p className="p-4 text-sm text-warn">{t("status.no_token")}</p>}</section>
          <Workspace />
        </TaskView>
        </SafetyModeProvider>
      </AppShell>
    </TaskOwner>
  );
}

/** The task tabs; activating the task tab (not the disabled "New task" one) returns from Settings to the task. */
function BackToTask() {
  const { show } = useSection();
  return (
    <div className="flex-1" onClick={(event) => {
      if (event.target instanceof Element && !event.target.closest('[aria-disabled="true"]')) show("tasks");
    }}>
      <TaskTabs />
    </div>
  );
}
