import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { connect, takeToken, type Client } from "./bridge/client";
import { Chat } from "./chat/Chat";
import { TaskTabs } from "./layout/TaskTabs";
import { Workspace } from "./layout/Workspace";

export function App() {
  const { t } = useTranslation();
  const [client, setClient] = useState<Client | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const token = takeToken();
    if (!token) {
      setMissing(true);
      return;
    }
    const live = connect({ token });
    setClient(live);
    return () => live.close();
  }, []);

  return (
    <div className="flex h-screen flex-col">
      <TaskTabs />
      <main className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section className="min-h-0">{client && <Chat client={client} />}
          {missing && <p className="p-4 text-sm text-warn">{t("status.no_token")}</p>}</section>
        <Workspace />
      </main>
    </div>
  );
}
