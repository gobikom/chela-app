import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { useStore, type Message } from "../bridge/store";
import { AgentStopped } from "../status/AgentStopped";
import { Button } from "../ui/Button";
import { Thinking } from "./Thinking";

const convert = (m: Message): ThreadMessageLike => ({
  id: m.id,
  role: m.role,
  content: [{ type: "text", text: m.text }],
});

const textOf = (message: AppendMessage) =>
  message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

function Bubble({ who }: { who: "chat.you" | "chat.chela" }) {
  const { t } = useTranslation();
  return (
    <MessagePrimitive.Root className="mb-3">
      <p className="text-xs font-semibold text-muted">{t(who)}</p>
      <div className="whitespace-pre-wrap rounded-md bg-panel p-3 text-sm">
        <MessagePrimitive.Parts />
      </div>
    </MessagePrimitive.Root>
  );
}
const UserMessage = () => <Bubble who="chat.you" />;
const AssistantMessage = () => <Bubble who="chat.chela" />;

export function Chat({ client }: { client: Pick<Client, "send"> }) {
  const { t } = useTranslation();
  const { messages, running, turnStartedAt, stopped, error, connection } = useStore();
  const last = messages[messages.length - 1];
  const silent = running && turnStartedAt !== null && (!last || last.role !== "assistant" || last.text === "");
  // An empty assistant placeholder would render an empty bubble: hide it until text arrives.
  const shown = last && last.role === "assistant" && last.text === "" ? messages.slice(0, -1) : messages;

  const runtime = useExternalStoreRuntime<Message>({
    messages: shown,
    isRunning: running,
    isDisabled: stopped !== null || connection !== "open",
    convertMessage: convert,
    onNew: async (message) => {
      const text = textOf(message).trim();
      if (text && client.send({ type: "prompt", text })) useStore.getState().addUser(text);
    },
    onCancel: async () => {
      client.send({ type: "interrupt" });
    },
  });

  const note =
    stopped !== null ? null : connection !== "open" ? t(`status.${connection}`) : error ? t(`error.${error}`, { defaultValue: t("error.unknown", { code: error }) }) : null;

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="flex h-full flex-col">
        <ThreadPrimitive.Viewport className="flex-1 overflow-y-auto p-4">
          <ThreadPrimitive.Empty>
            <p className="text-sm text-muted">{t("chat.empty")}</p>
          </ThreadPrimitive.Empty>
          <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
          {silent && <Thinking since={turnStartedAt} />}
          {stopped !== null && <AgentStopped reason={stopped} />}
        </ThreadPrimitive.Viewport>
        {note && (
          <p role="status" className="px-4 pb-1 text-sm text-warn">
            {note}
          </p>
        )}
        <ComposerPrimitive.Root className="flex gap-2 border-t border-line p-3">
          <ComposerPrimitive.Input
            rows={1}
            placeholder={t("chat.placeholder")}
            aria-label={t("chat.placeholder")}
            className="flex-1 resize-none rounded-md border border-line bg-panel p-2 text-sm"
          />
          {running ? (
            <ThreadPrimitive.If running>
              <ComposerPrimitive.Cancel asChild>
                <Button variant="ghost">{t("chat.interrupt")}</Button>
              </ComposerPrimitive.Cancel>
            </ThreadPrimitive.If>
          ) : (
            <ComposerPrimitive.Send asChild>
              <Button>{t("chat.send")}</Button>
            </ComposerPrimitive.Send>
          )}
        </ComposerPrimitive.Root>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
