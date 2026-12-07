import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { connect, type Client } from "../bridge/client";
import { type ManagedTask, type TaskId, taskSocket } from "../bridge/management";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import { Chat } from "../chat/Chat";
import { Workspace } from "./Workspace";

type Open = (url: string, protocols: string[]) => WebSocket;
const offline: Pick<Client, "send" | "retry"> = { send: () => false, retry: () => {} };

function Panel({ task, token, open, selected, initial }: {
  task: ManagedTask;
  token: string;
  open?: Open;
  selected: boolean;
  initial: boolean;
}) {
  const { t } = useTranslation();
  const [store] = useState(createTaskStore);
  const [client, setClient] = useState<Client | null>(null);
  const url = taskSocket(task.task);
  const ready = task.phase === "ready";
  useEffect(() => {
    if (!url || !ready) return;
    const socket = connect({ store, token, url, socket: open });
    setClient(socket);
    return () => {
      socket.close();
      setClient(null);
    };
  }, [ready, store, token, url, open]);

  return (
    <div
      id={`panel-${task.task}`}
      aria-labelledby={`tab-${task.task}`}
      role="tabpanel"
      hidden={!selected}
      className="min-h-0 flex-1"
    >
      <TaskOwner store={store}>
        {task.phase !== "ready" && <p role="status">{t(`tabs.phase.${task.phase}`)}</p>}
        <div className="grid h-full min-h-0 grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <section className="min-h-0">
            <Chat
              client={ready ? (client ?? offline) : offline}
              composerId={initial ? "composer-input" : `composer-${task.task}`}
              interactive={ready && client !== null}
            />
          </section>
          <Workspace />
        </div>
      </TaskOwner>
    </div>
  );
}

type Props = {
  tasks: ManagedTask[];
  token: string;
  open?: Open;
  connected: boolean;
  creating: boolean;
  create: () => void;
  close: (task: TaskId) => void;
};

export function ManagedDeck({ tasks, token, open, connected, creating, create, close }: Props) {
  const { t } = useTranslation();
  const [requested, setRequested] = useState<TaskId | null>(null);
  const current = tasks.find((task) => task.task === requested) ?? tasks[0];

  return (
    <>
      <div className="flex items-center gap-2">
        <div role="tablist" aria-label={t("tabs.label")} className="flex flex-1 gap-1">
          {tasks.map((task, index) => {
            const selected = current?.task === task.task;
            return (
              <button
                key={task.task}
                id={`tab-${task.task}`}
                type="button"
                role="tab"
                aria-controls={`panel-${task.task}`}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setRequested(task.task)}
                onKeyDown={(event) => {
                  const { key } = event;
                  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
                  event.preventDefault();
                  const direction = key === "ArrowLeft" ? -1 : 1;
                  const nextIndex = key === "Home" ? 0
                    : key === "End" ? tasks.length - 1
                      : (index + direction + tasks.length) % tasks.length;
                  const next = tasks[nextIndex];
                  if (!next) return;
                  setRequested(next.task);
                  document.getElementById(`tab-${next.task}`)?.focus();
                }}
              >
                {t("tabs.named", { number: index + 1 })}
              </button>
            );
          })}
        </div>
        <button data-task-action="create" type="button" disabled={!connected || creating || tasks.length >= 2} onClick={create}>
          {t("tabs.new")}
        </button>
        {tasks.map((task, index) => (
          <button
            key={task.task}
            data-task-action="close"
            type="button"
            disabled={!connected || (task.phase !== "ready" && task.phase !== "starting")}
            onClick={() => close(task.task)}
          >
            {t("tabs.close", { number: index + 1 })}
          </button>
        ))}
      </div>
      {tasks.map((task) => (
        <Panel
          key={task.task}
          task={task}
          token={token}
          open={open}
          selected={current?.task === task.task}
          initial={task.request === null}
        />
      ))}
    </>
  );
}
