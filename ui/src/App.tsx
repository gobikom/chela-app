import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { connect, type Client } from "./bridge/client";
import { TaskOwner } from "./bridge/owner";
import { createTaskStore, type TaskStore } from "./bridge/store";
import { Chat } from "./chat/Chat";
import { LanguageSwitch } from "./layout/LanguageSwitch";
import { TaskTabs } from "./layout/TaskTabs";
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
      <div className="flex h-screen flex-col">
        <div className="flex items-end border-b border-line bg-panel">
          <div className="flex-1">
            <TaskTabs />
          </div>
          <LanguageSwitch />
        </div>
        <main className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <section className="min-h-0">{client && <Chat client={client} />}
            {missing && <p className="p-4 text-sm text-warn">{t("status.no_token")}</p>}</section>
          <Workspace />
        </main>
      </div>
    </TaskOwner>
  );
}
