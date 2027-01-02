import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { queueOf, type Discarded, type MessageItem, type ModelItem, type Queue, type QueueState, type Sender } from "../bridge/queue";
import { editedMessage, firstMessage, safetyLine, same, shownText, type Level } from "../bridge/queue-reducer";
import { SentFiles } from "../layout/AttachFiles";
import { modelLabel } from "../layout/model-choice";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Dialog } from "../ui/Dialog";
import { FieldArea } from "../ui/Field";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { useLevelName, useSafetyActions } from "./SafetyChange";

// Only how many messages waited before a reload is kept, never their text.
const COUNT_PREFIX = "chela.waiting-count.";
const countKey = (composer: string) => COUNT_PREFIX + composer;
function readWaitingCount(composer: string): number {
  try {
    const raw = sessionStorage.getItem(countKey(composer));
    const n = raw === null ? 0 : Number(raw);
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}
function clearWaitingCount(composer: string): void {
  try { sessionStorage.removeItem(countKey(composer)); } catch { /* private storage is not required */ }
}
function writeWaitingCount(composer: string, count: number): void {
  try {
    if (count > 0) sessionStorage.setItem(countKey(composer), String(count));
    else sessionStorage.removeItem(countKey(composer));
  } catch { /* private storage is not required */ }
}

/** This task's queue, and a slice of it for the view. */
export function useQueue(): Queue {
  return queueOf(useOwnerStore());
}
export function useQueueState<T>(select: (state: QueueState) => T): T {
  return useStore(useQueue().store, select);
}

/** The model waiting in the line, for the menu that shows what was picked. */
export const useQueuedModel = () => useQueueState((q) => [...q.items].reverse().flatMap((item) => (item.kind === "model" ? [item.model] : []))[0] ?? null);

/**
 * Sends the next in line whenever the task or the line changes, and whenever this window may again (`ready`: it has a
 * chat; `online` and `blocked` are read through `send`). Mounted with each task's chat, shown or not.
 */
export function useQueueRunner(send: Sender, ready: boolean, online: boolean, blocked: boolean) {
  const task = useOwnerStore();
  const queue = useQueue();
  useEffect(() => {
    if (!ready) return;
    let live = true;
    // After the event that changed things has been applied whole, never inside it.
    const look = () => queueMicrotask(() => { if (live) queue.step(send); });
    look();
    const offTask = task.subscribe(look);
    const offQueue = queue.store.subscribe(look);
    return () => { live = false; offTask(); offQueue(); };
  }, [task, queue, send, ready, online, blocked]);
}

/** Above the message box: what waits to be sent, in order, with what can be done about it. */
export function QueuePanel({ composer, fits, compact = false, steerId, canSteer, onSteer, onDiscard, onSave }: {
  composer: string;
  /** False says why and keeps the edit open. */
  fits: (item: MessageItem, text: string) => boolean;
  compact?: boolean;
  /** The waiting row reserved until its Send now result is known. */
  steerId?: string;
  canSteer?: (id: string) => boolean;
  onSteer?: (id: string) => void;
  onDiscard?: (discarded: Discarded) => void;
  onSave?: (item: MessageItem) => void;
}) {
  const { t } = useTranslation();
  const queue = useQueue();
  const state = useQueueState((q) => q);
  const all = state.items;
  const paused = useQueueState((q) => q.paused);
  const editing = useQueueState((q) => q.editing);
  const applying = useQueueState((q) => q.applying);
  const said = useQueueState((q) => q.said);
  const open = useOwner((s) => s.connection === "open" && s.stopped === null);
  const sentHere = useOwner((s) => s.messages.filter((m) => m.role === "user").length);
  // The count left by the page before this one. A view drawn again while its messages still wait lost nothing.
  const storedCount = useRef<number | null>(null);
  const sentBefore = useRef(sentHere);
  const [reloadCount, setReloadCount] = useState(0);
  const [clearAsk, setClearAsk] = useState(false);
  const clearButton = useRef<HTMLElement | null>(null);
  const cleared = useRef(false);
  const level = useOwner((s) => s.safety?.level ?? null);
  const name = useLevelName();
  const actions = useSafetyActions();
  // A task's first message is on its way, not waiting, unless something holds it; the row being edited stays, with its words.
  const items = all.filter((item) => item.kind !== "message" || !item.first || paused !== null || state.wanted !== null || item.id === editing);
  // The one line that says what Safety changes on the way.
  const line = safetyLine(state);
  const asked = !!line?.level && state.asked !== null && same(state.asked.level, line.level);
  const panel = useRef<HTMLDivElement>(null);
  // Where the focus goes once the row or button that had it is gone or back.
  const focusNext = useRef<{ row: string; action: "edit" | "remove" } | "composer" | null>(null);
  const focusedSteer = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const next = focusNext.current;
    const sendNow = focusedSteer.current;
    if (sendNow && sendNow.isConnected && document.activeElement !== sendNow) focusedSteer.current = null;
    if (sendNow && !sendNow.isConnected) {
      focusedSteer.current = null;
      const active = document.activeElement;
      // Do not steal focus if the person already moved to another control.
      if (next === null && (active === null || active === document.body || active === sendNow || !active.isConnected)) document.getElementById(composer)?.focus();
    }
    if (next === null) return;
    focusNext.current = null;
    const button = next === "composer" ? null : panel.current?.querySelector<HTMLElement>(`[data-row="${next.row}"] [data-action="${next.action}"]`);
    (button ?? document.getElementById(composer))?.focus();
  });
  const count = items.filter((item) => item.kind === "message").length;
  const countBefore = useRef(count);
  // A count from before this page loaded is shown once and then cleared; only the number was kept.
  useEffect(() => {
    if (storedCount.current === null) storedCount.current = countBefore.current > 0 ? 0 : readWaitingCount(composer);
    const n = storedCount.current;
    if (n > 0) {
      clearWaitingCount(composer);
      setReloadCount(n);
    }
  }, [composer]);
  // Once the person has written again, whether it was sent or waits, the notice has done its work.
  useEffect(() => {
    if (sentHere > sentBefore.current || count > countBefore.current) setReloadCount(0);
    countBefore.current = count;
  }, [sentHere, count]);
  // What is counted is what is shown as waiting, a held first message too.
  useEffect(() => { writeWaitingCount(composer, count); }, [composer, count]);
  const clearAll = () => {
    focusNext.current = "composer";
    cleared.current = clearAsk;
    setClearAsk(false);
    const discarded = queue.clear();
    onDiscard?.(discarded);
  };
  // The page under the question takes no focus until the question is gone, which is after the layout effect above.
  useEffect(() => {
    if (clearAsk || !cleared.current) return;
    cleared.current = false;
    document.getElementById(composer)?.focus();
  }, [clearAsk, composer]);
  // Fewer than two are left (one was removed meanwhile): the question is over, and does not come back with the next message.
  if (clearAsk && count < 2) setClearAsk(false);
  const askClear = (event: MouseEvent<HTMLButtonElement>) => {
    clearButton.current = event.currentTarget;
    if (count >= 2) setClearAsk(true);
    else clearAll();
  };
  // Only what is said after this view was mounted is announced.
  const [before] = useState(() => said?.n ?? 0);

  const rows = [...(line?.ahead ? ["safety"] : []), ...items.map((item) => item.id), ...(line && !line.ahead ? ["safety"] : [])];
  const remove = (id: string) => {
    const at = rows.indexOf(id);
    const near = rows[at + 1] ?? rows[at - 1];
    focusNext.current = near ? { row: near, action: "remove" } : "composer";
    if (id === "safety") actions?.send({ type: "cancel_safety" });
    else {
      const discarded = queue.remove(id);
      onDiscard?.(discarded);
    }
  };
  const finish = (id: string, text?: string) => {
    const item = items.find((row): row is MessageItem => row.id === id && row.kind === "message");
    if (text !== undefined && item && !fits(item, text)) return;
    focusNext.current = { row: id, action: "edit" };
    if (text === undefined) queue.edit(null);
    else {
      const saved = queue.save(id, text);
      if (saved) onSave?.(saved);
    }
  };
  let number = 0;

  const change = (row: string, words: string, ahead: boolean, note: { failed: boolean; before?: boolean; more?: ReactNode; cancels?: string; disabled: boolean }, kind: "safety" | ModelItem["kind"]) => (
    <li key={row} data-row={row} data-change={kind}
      className={`flex items-center gap-2 bg-ctl px-3 py-1 text-text2 ${kind === "safety" && !ahead && editing === null ? "sticky bottom-0" : ""}`}>
      <span aria-hidden="true" className="grid w-4 shrink-0 place-items-center"><Icon name="settings" size={14} /></span>
      <p className="m-0 min-w-0 flex-1 py-1.5 text-13 [overflow-wrap:anywhere]">
        {words}
        {note.failed && <span className="ms-2 text-warn">{t("queue.change_failed")}</span>}
        {note.before && <span className="block text-xs text-muted">{t("queue.before_note")}</span>}
        {note.more}
      </p>
      <IconButton data-action="remove" aria-label={t("queue.cancel_change", { change: note.cancels ?? words })} title={t("queue.cancel_change", { change: note.cancels ?? words })}
        disabled={note.disabled} onClick={() => remove(row)}>
        <Icon name="x" size={14} />
      </IconButton>
    </li>
  );
  const safety = () => {
    if (!line) return null;
    // Said against what will be in use by then.
    const say = (to: Level, ahead: boolean, from: Level | null) => {
      const then = ahead ? "queue.first" : "queue.then";
      return from && to.sandbox === from.sandbox ? t(to.ask ? `${then}_ask_on` : `${then}_ask_off`) : t(`${then}_safety`, { level: name(to.sandbox) });
    };
    const words = line.level ? say(line.level, line.ahead, line.ahead ? level : firstMessage(state)?.limit ?? level) : t("queue.elsewhere");
    // A pick made after the one the first message needs: the x takes both back.
    const next = line.next && say(line.next, false, line.level);
    // Looser is asked about again, as the first time.
    const wanted = state.failed ? state.wanted : null;
    // While chela's notice of the failure shows, the way on is in it.
    const way = actions && !state.report?.failed && (wanted
      ? (event: MouseEvent<HTMLButtonElement>) => actions.request(wanted, event.currentTarget)
      : line.note === "elsewhere" && line.level ? () => queue.resume() : null);
    // Going on sends nothing while a row is being edited, so the button that only goes on is off until then.
    const held = !wanted && editing !== null;
    const more = (
      <>
        {next && <span className="block">{next}</span>}
        {line.note === "elsewhere" && line.level && <span className="block text-xs text-warn">{t("queue.elsewhere_held")}</span>}
        {way && <span className="mt-1 block"><Button variant="secondary" size="sm" disabled={!open || held} onClick={way}>{t("safety.change.retry")}</Button></span>}
      </>
    );
    // Once asked for, the Safety notice says what it waits for: a reply, or a background command.
    return change("safety", words, line.ahead, { failed: line.note === "failed", before: line.ahead && !line.note && !asked && state.paused !== "stopped", more, cancels: next ? `${words}, ${next}` : words, disabled: asked }, "safety");
  };

  const saidNow = said && said.n > before ? said : null;
  const visibleNotice = saidNow?.key === "queue.steerReturned";
  const showNotice = visibleNotice || reloadCount > 0;
  return (
    <>
      <p role="status" className={showNotice ? "m-0 px-4 pb-1 text-sm text-text2" : "sr-only"} data-queue-announce>
        {reloadCount > 0 && <span data-queue-reload>{t("queue.reload_lost", { count: reloadCount })}</span>}
        {reloadCount > 0 && saidNow && " "}
        {saidNow && <span key={saidNow.n}>{t(saidNow.key, { count: saidNow.count })}</span>}
      </p>
      {rows.length > 0 && (
        <div ref={panel} className="shrink-0 px-3">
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
                  <Button size="sm" disabled={!open || editing !== null} aria-describedby={editing !== null ? `${composer}-queue-editing` : undefined} onClick={() => { focusNext.current = "composer"; queue.resume(); }}>{t("queue.resume")}</Button>
                  <Button variant="secondary" size="sm" onClick={askClear}>{t("queue.clear")}</Button>
                </span>
              )}
            </div>
            {/* While a row is edited a change row scrolls with the list: the editor needs the room more than it does. */}
            {line?.ahead && editing === null && <ul className="m-0 list-none border-b border-row-line p-0">{safety()}</ul>}
            <ol className={`m-0 list-none divide-y divide-row-line overflow-y-auto p-0 ${editing !== null ? "max-h-52 [@media(max-height:700px)]:max-h-36" : compact ? "max-h-20" : "max-h-[min(13rem,24vh)] [@media(max-height:700px)]:max-h-20"}`}>
              {line?.ahead && editing !== null && safety()}
              {items.map((item) => {
                if (item.kind === "message") {
                  const at = ++number;
                  const pending = steerId === item.id;
                  return (
                    <li key={item.id} data-row={item.id} className="flex items-start gap-2 px-3 py-1">
                      <span aria-hidden="true" className="w-4 shrink-0 py-1.5 text-xs text-muted">{at}</span>
                      {!pending && editing === item.id
                        ? <Editor item={item} number={at} hintId={`${composer}-queue-editing`} onType={(text) => queue.typed(item, text)} onSave={(text) => finish(item.id, text)} onCancel={() => finish(item.id)} />
                        : (
                          <>
                            <div className="min-w-0 flex-1 py-1.5">
                              <p className="m-0 line-clamp-2 whitespace-pre-wrap text-13 [overflow-wrap:anywhere]">{shownText(item)}</p>
                              {item.files.length > 0 && <SentFiles files={item.files} />}
                              {pending && <p className="m-0 mt-1 text-xs text-muted">{t("queue.steerPending")}</p>}
                              {item.uncertainSteer && <p className="m-0 mt-1 text-xs text-warn">{t("queue.steerMaybe")}</p>}
                            </div>
                            {!pending && (
                              <>
                                {onSteer && canSteer?.(item.id) && (
                                  <Button variant="secondary" size="sm" data-action="steer" aria-label={t("queue.steerLabel", { number: at })}
                                    onFocus={(event) => { focusedSteer.current = event.currentTarget; }}
                                    onClick={(event) => { focusedSteer.current = event.currentTarget; onSteer(item.id); }}>
                                    {t("queue.steer")}
                                  </Button>
                                )}
                                {editedMessage(item, shownText(item)) && (
                                  <IconButton data-action="edit" aria-label={t("queue.edit", { number: at })} title={t("queue.edit", { number: at })} onClick={() => queue.edit(item.id)}>
                                    <Icon name="edit" size={14} />
                                  </IconButton>
                                )}
                                <IconButton data-action="remove" aria-label={t("queue.remove", { number: at })} title={t("queue.remove", { number: at })} onClick={() => remove(item.id)}>
                                  <Icon name="x" size={14} />
                                </IconButton>
                              </>
                            )}
                          </>
                        )}
                    </li>
                  );
                }
                return change(item.id, t("queue.then_model", { model: modelLabel(item.model) }), false, { failed: item.failed === true, disabled: applying === item.id }, item.kind);
              })}
              {line && !line.ahead && safety()}
            </ol>
          </Card>
        </div>
      )}
      {clearAsk && <ClearAllDialog count={count} opener={clearButton.current} onKeep={() => setClearAsk(false)} onClear={clearAll} />}
    </>
  );
}

/** Clear all asks first when two or more messages wait; Cancel has the first focus and Esc keeps them. */
function ClearAllDialog({ count, opener, onKeep, onClear }: { count: number; opener: HTMLElement | null; onKeep: () => void; onClear: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <Dialog labelledBy={`${id}-title`} describedBy={`${id}-what`} opener={opener} onClose={onKeep}>
      <div className="flex flex-col gap-3 p-5" onKeyDown={(event) => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}>
        <h2 id={`${id}-title`} className="m-0 text-lg font-bold">{t("queue.clear_title")}</h2>
        <p id={`${id}-what`} className="m-0 text-13.5">{t("queue.clear_body", { count })}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" data-autofocus onClick={onKeep}>{t("queue.cancel")}</Button>
          <Button variant="danger" onClick={onClear}>{t("queue.clear")}</Button>
        </div>
      </div>
    </Dialog>
  );
}

/** One waiting message being changed. Enter saves and Shift+Enter is a new line, as in the message box; Esc keeps the old words. */
function Editor({ item, number, hintId, onType, onSave, onCancel }: { item: MessageItem; number: number; hintId: string; onType: (text: string) => void; onSave: (text: string) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(() => shownText(item));
  const actions = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const box = field.current;
    box?.focus();
    box?.setSelectionRange(box.value.length, box.value.length);
    // Focus brings only the field into view; Save, Cancel and the line beside them come with it.
    actions.current?.scrollIntoView?.({ block: "nearest" });
  }, []);
  const fine = text.trim() !== "" || item.files.some((file) => file.id !== undefined);
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // In macOS WebKit the Enter that confirms an input method comes after composition ended, as keyCode 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
    else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (fine && !event.repeat) onSave(text.trim()); }
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5 py-1">
      <FieldArea ref={field} size="sm" rows={2} value={text} aria-label={t("queue.edit_label", { number })} onChange={(event) => { setText(event.target.value); onType(event.target.value); }} onKeyDown={keys} />
      <div ref={actions} className="flex scroll-my-1 flex-wrap items-center gap-2">
        <Button size="sm" disabled={!fine} onClick={() => onSave(text.trim())}>{t("queue.save")}</Button>
        <Button variant="secondary" size="sm" onClick={onCancel}>{t("queue.cancel")}</Button>
        <span id={hintId} className="min-w-0 text-xs text-muted">{t("queue.editing", { number })}</span>
      </div>
      {/* Last: many files must not push Save and Cancel out of the list. */}
      {item.files.length > 0 && <SentFiles files={item.files} />}
    </div>
  );
}


