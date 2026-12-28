import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { levelInForce, messagesWaiting, queueOf, tightenFirst, type MessageItem, type Queue, type QueueState, type SafetyItem, type Sender } from "../bridge/queue";
import { SentFiles } from "../layout/AttachFiles";
import { modelLabel } from "../layout/model-choice";
import type { SafetyLevel } from "../protocol";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { FieldArea } from "../ui/Field";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { useLevelName } from "./SafetyChange";

/** This task's queue, and a slice of it for the view. */
export function useQueue(): Queue {
  return queueOf(useOwnerStore());
}
export function useQueueState<T>(select: (state: QueueState) => T): T {
  return useStore(useQueue().store, select);
}

/** The level and the model waiting in the line, for the menus that show what was picked. */
export const useQueuedSafety = () => useQueueState((q) => q.items.find((item): item is SafetyItem => item.kind === "safety") ?? null);
export const useQueuedModel = () => useQueueState((q) => [...q.items].reverse().flatMap((item) => (item.kind === "model" ? [item.model] : []))[0] ?? null);

/**
 * When a waiting Safety level applies, as it stands now: before the waiting messages (it only tightens), after them (it
 * only loosens), or both (the tightening part first).
 */
export function safetyOrder(to: SafetyLevel, from: SafetyLevel): "before" | "after" | "split" {
  const first = tightenFirst(to, from);
  if (!first) return "after";
  return first.sandbox === to.sandbox && first.ask === to.ask ? "before" : "split";
}

/**
 * Sends the next in line whenever the task or the line changes and nothing stands in the way. `ready`: this window may send
 * now (connected, online, asking not blocked). Mounted with each task's chat, shown or not.
 */
export function useQueueRunner(send: Sender, ready: boolean) {
  const task = useOwnerStore();
  const queue = useQueue();
  const latest = useRef({ send, ready });
  latest.current = { send, ready };
  useEffect(() => {
    let live = true;
    // After the event that changed things has been applied whole, never inside it.
    const look = () => queueMicrotask(() => { if (live && latest.current.ready) queue.step(latest.current.send); });
    look();
    const offTask = task.subscribe(look);
    const offQueue = queue.store.subscribe(look);
    return () => { live = false; offTask(); offQueue(); };
  }, [task, queue, ready]);
}

/** Above the message box: what waits to be sent, in order, with what can be done about it. */
export function QueuePanel({ composer, fits, compact = false }: { composer: string; /** False says why and keeps the edit open. */ fits: (item: MessageItem, text: string) => boolean; compact?: boolean }) {
  const { t } = useTranslation();
  const queue = useQueue();
  const items = useQueueState((q) => q.items);
  const paused = useQueueState((q) => q.paused);
  const editing = useQueueState((q) => q.editing);
  const applying = useQueueState((q) => q.applying?.id ?? null);
  const said = useQueueState((q) => q.said);
  const open = useOwner((s) => s.connection === "open" && s.stopped === null);
  const level = useOwner((s) => s.safety?.level ?? null);
  const inForce = useOwner(levelInForce);
  // While a lost socket leaves it unknown, a waiting choice keeps the place it was last shown in.
  const known = useRef(inForce);
  if (inForce) known.current = inForce;
  const name = useLevelName();
  const list = useRef<HTMLOListElement>(null);
  // Where the focus goes once the row or button that had it is gone or back.
  const focusNext = useRef<{ row: string; action: "edit" | "remove" } | "composer" | null>(null);
  useLayoutEffect(() => {
    const next = focusNext.current;
    if (next === null) return;
    focusNext.current = null;
    const button = next === "composer" ? null : list.current?.querySelector<HTMLElement>(`[data-row="${next.row}"] [data-action="${next.action}"]`);
    (button ?? document.getElementById(composer))?.focus();
  });
  const count = messagesWaiting(items);
  // Only what is said after this view was mounted is announced.
  const [before] = useState(() => said?.n ?? 0);

  const remove = (id: string) => {
    const at = items.findIndex((item) => item.id === id);
    const near = items[at + 1] ?? items[at - 1];
    focusNext.current = near ? { row: near.id, action: "remove" } : "composer";
    queue.remove(id);
  };
  const finish = (id: string, text?: string) => {
    const item = items.find((row): row is MessageItem => row.id === id && row.kind === "message");
    if (text !== undefined && item && !fits(item, text)) return;
    focusNext.current = { row: id, action: "edit" };
    if (text === undefined) queue.edit(null);
    else queue.save(id, text);
  };
  let number = 0;
  // A level that only tightens is shown first: that is when it applies.
  const order = (item: SafetyItem) => (known.current ? safetyOrder(item.level, known.current) : "after");
  const early = items.find((item) => item.kind === "safety" && count > 0 && order(item) === "before");
  const shown = early ? [early, ...items.filter((item) => item !== early)] : items;

  return (
    <>
      <p role="status" className="sr-only" data-queue-announce>
        {said && said.n > before && <span key={said.n}>{t(said.key, { count: said.count })}</span>}
      </p>
      {items.length > 0 && (
        <div className="px-3">
          <Card as="section" variant="list" aria-labelledby={`${composer}-queue-title`} data-queue={paused ? "paused" : "waiting"}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                <h2 id={`${composer}-queue-title`} className={`m-0 text-13 font-semibold ${paused ? "text-warn" : ""}`}>
                  {paused ? t("queue.paused_title", { count, reason: t(`queue.reason.${paused}`) }) : count === 0 ? t("queue.title_change") : t("queue.title", { count })}
                </h2>
                {count > 0 && <p className="m-0 text-xs text-muted">{t(paused ? "queue.paused_note" : "queue.note")}</p>}
              </div>
              {paused && (
                <span className="flex gap-2">
                  <Button size="sm" disabled={!open} onClick={() => { focusNext.current = "composer"; queue.resume(); }}>{t("queue.resume")}</Button>
                  <Button variant="secondary" size="sm" onClick={() => { focusNext.current = "composer"; queue.clear(); }}>{t("queue.clear")}</Button>
                </span>
              )}
            </div>
            <ol ref={list} className={`m-0 list-none divide-y divide-row-line overflow-y-auto p-0 ${compact ? "max-h-20" : "max-h-[min(13rem,24vh)]"}`}>
              {shown.map((item) => {
                if (item.kind === "message") {
                  const at = ++number;
                  return (
                    <li key={item.id} data-row={item.id} className="flex items-start gap-2 px-3 py-1">
                      <span aria-hidden="true" className="w-4 shrink-0 py-1.5 text-xs text-muted">{at}</span>
                      {editing === item.id
                        ? <Editor item={item} number={at} onSave={(text) => finish(item.id, text)} onCancel={() => finish(item.id)} />
                        : (
                          <>
                            <div className="min-w-0 flex-1 py-1.5">
                              <p className="m-0 line-clamp-2 whitespace-pre-wrap text-13 [overflow-wrap:anywhere]">{item.text}</p>
                              {item.files.length > 0 && <SentFiles files={item.files} />}
                            </div>
                            <IconButton data-action="edit" aria-label={t("queue.edit", { number: at })} title={t("queue.edit", { number: at })} onClick={() => queue.edit(item.id)}>
                              <Icon name="edit" size={14} />
                            </IconButton>
                            <IconButton data-action="remove" aria-label={t("queue.remove", { number: at })} title={t("queue.remove", { number: at })} onClick={() => remove(item.id)}>
                              <Icon name="x" size={14} />
                            </IconButton>
                          </>
                        )}
                    </li>
                  );
                }
                const when = item.kind === "safety" && count > 0 ? order(item) : "after";
                const then = when === "before" ? "queue.first" : "queue.then";
                const words = item.kind === "model" ? t("queue.then_model", { model: modelLabel(item.model) })
                  : level && item.level.sandbox === level.sandbox ? t(item.level.ask ? `${then}_ask_on` : `${then}_ask_off`)
                    : t(`${then}_safety`, { level: name(item.level.sandbox) });
                return (
                  <li key={item.id} data-row={item.id} data-change={item.kind} className="flex items-center gap-2 bg-ctl px-3 py-1 text-text2">
                    <span aria-hidden="true" className="grid w-4 shrink-0 place-items-center"><Icon name="settings" size={14} /></span>
                    <p className="m-0 min-w-0 flex-1 py-1.5 text-13 [overflow-wrap:anywhere]">
                      {words}
                      {item.failed && <span className="ms-2 text-warn">{t("queue.change_failed")}</span>}
                      {/* Once handed over, the Safety notice says what it waits for: a reply, or a background command. */}
                      {!item.failed && when !== "after" && applying !== item.id && <span className="block text-xs text-muted">{t(when === "before" ? "queue.before_note" : "queue.split_note")}</span>}
                    </p>
                    <IconButton data-action="remove" aria-label={t("queue.cancel_change", { change: words })} title={t("queue.cancel_change", { change: words })}
                      disabled={applying === item.id} onClick={() => remove(item.id)}>
                      <Icon name="x" size={14} />
                    </IconButton>
                  </li>
                );
              })}
            </ol>
          </Card>
        </div>
      )}
    </>
  );
}

/** One waiting message being changed. Enter saves and Shift+Enter is a new line, as in the message box; Esc keeps the old words. */
function Editor({ item, number, onSave, onCancel }: { item: MessageItem; number: number; onSave: (text: string) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(item.text);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const box = field.current;
    box?.focus();
    box?.setSelectionRange(box.value.length, box.value.length);
  }, []);
  const fine = text.trim() !== "";
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // In macOS WebKit the Enter that confirms an input method comes after composition ended, as keyCode 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
    else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (fine && !event.repeat) onSave(text.trim()); }
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5 py-1">
      <FieldArea ref={field} size="sm" rows={2} value={text} aria-label={t("queue.edit_label", { number })} onChange={(event) => setText(event.target.value)} onKeyDown={keys} />
      {item.files.length > 0 && <SentFiles files={item.files} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={!fine} onClick={() => onSave(text.trim())}>{t("queue.save")}</Button>
        <Button variant="secondary" size="sm" onClick={onCancel}>{t("queue.cancel")}</Button>
        <span className="min-w-0 text-xs text-muted">{t("queue.editing", { number })}</span>
      </div>
    </div>
  );
}


