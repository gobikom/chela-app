import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { connect, type Client } from "./bridge/client";
import { Chat } from "./chat/Chat";
import { LanguageSwitch } from "./layout/LanguageSwitch";
import { TaskTabs } from "./layout/TaskTabs";
import { Workspace } from "./layout/Workspace";

type Props = { token: string | null; open?: (url: string, protocols: string[]) => WebSocket };

export function App({ token, open }: Props) {
  const { t } = useTranslation();
  const [client, setClient] = useState<Client | null>(null);
  const missing = token === null || token === "";
  useEffect(() => {
    if (missing) return;
    const live = connect({ token, socket: open });
    setClient(live);
    return () => {
      live.close();
      setClient(null);
    };
  }, [token, open, missing]);

  return (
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
  );
}
