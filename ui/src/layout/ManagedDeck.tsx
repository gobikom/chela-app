import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { connect, type Client } from "../bridge/client";
import type { CreateOptions, Outcome } from "../bridge/manager-client";
import { type ManagedTask, type TaskId, type TaskPhase, taskSocket } from "../bridge/management";
import { type Attention, useTaskAttention } from "../bridge/attention";
import { OwnerContext, TaskOwner } from "../bridge/owner";
import { createTaskStore, type TaskStore } from "../bridge/store";
import { Chat } from "../chat/Chat";
import { STRIP, TaskView, useSection } from "./AppShell";
import { TabLabel, dotClass } from "./AttentionChip";
import { FolderBar } from "./FolderBar";
import { NewTaskDialog } from "./NewTaskDialog";
import { useModelChoice } from "./model-choice";
import { useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";
import { Welcome } from "./Welcome";
import { Workspace } from "./Workspace";

type Open = (url: string, protocols: string[]) => WebSocket;
const offline: Pick<Client, "send" | "retry"> = { send: () => false, retry: () => {} };

// Tab dot colour only; the same phase is announced as text in "Task updates".
const PHASE_DOT: Record<TaskPhase, string> = {
  ready: "bg-accent", starting: "bg-muted", closing: "bg-muted",
  stopped: "bg-warn", unconfirmed: "bg-warn", failed: "bg-warn", failed_unconfirmed: "bg-warn",
};

/** Gives AI services (drawn by TaskView) the selected task's store; with no task there is none. */
function VisibleTask({ store, children }: { store: TaskStore | null; children: ReactNode }) {
  // Always the same element type: swapping it when a task appears would remount every panel (and redial its socket).
  return <OwnerContext.Provider value={store}>{children}</OwnerContext.Provider>;
}

function startupFailed(phase: TaskPhase): boolean {
  return phase === "failed" || phase === "failed_unconfirmed";
}

/**
 * Reports one task's attention up to the deck (which draws the tab and the announcement outside the task view).
 * The selected-store reporter (`onVisible`) cannot serve: tabs need every task, not only the selected one.
 * Lives inside the task's owner and renders nothing.
 */
function AttentionReporter({ id, visible, interactive, onAttention }: {
  id: TaskId; visible: boolean; interactive: boolean;
  onAttention: (id: TaskId, attention: Attention | null) => void;
}) {
  const attention = useTaskAttention(visible, interactive);
  useEffect(() => { onAttention(id, attention); }, [id, attention, onAttention]);
  useEffect(() => () => onAttention(id, null), [id, onAttention]);
  return null;
}

function Panel({ task, token, open, selected, initial, barSlot, onVisible, onAttention }: {
  task: ManagedTask;
  /** The strip's right-hand slot: the selected task's folder bar is drawn there, whatever section is showing. */
  barSlot: HTMLElement | null;
  token: string;
  open?: Open;
  selected: boolean;
  initial: boolean;
  /** Reports this task's store while it is the selected one, so AI services can read the visible task. */
  onVisible: (update: (current: TaskStore | null) => TaskStore | null) => void;
  /** Reports this task's attention (null when none, and on unmount). Must be a stable callback. */
  onAttention: (id: TaskId, attention: Attention | null) => void;
}) {
  const { t } = useTranslation();
  const { section } = useSection();
  const [store] = useState(createTaskStore);
  const [client, setClient] = useState<Client | null>(null);
  const active = useRef<Client | null>(null);
  const url = taskSocket(task.task);
  const ready = task.phase === "ready";
  useEffect(() => {
    if (!selected) return;
    onVisible(() => store);
    return () => onVisible((current) => (current === store ? null : current));
  }, [selected, store, onVisible]);
  // Socket identity outlives its Ready phase so Stopped can keep the final frames.
  useLayoutEffect(() => () => {
    active.current?.close();
    active.current = null;
  }, [store, token, url, open]);
  useLayoutEffect(() => {
    if (task.phase === "stopped") {
      if (active.current) active.current.drain();
      else store.getState().setConnection("terminal");
    } else if (url && ready) {
      const { connection, stopped } = store.getState();
      if (!active.current && connection !== "terminal" && stopped === null) {
        active.current = connect({ store, token, url, socket: open, stopReconnectOnAgentStop: true });
      }
      setClient(active.current);
    } else if (active.current) {
      active.current.close();
      active.current = null;
      store.getState().setConnection("closed");
      setClient(null);
    }
  }, [task.phase, ready, store, token, url, open]);

  return (
    <div
      id={`panel-${task.task}`}
      aria-labelledby={`tab-${task.task}`}
      role="tabpanel"
      hidden={!selected}
      className={selected ? "flex min-h-0 flex-1 flex-col" : undefined}
    >
      <TaskOwner store={store}>
        <AttentionReporter id={task.task} visible={selected && section === "tasks"}
          interactive={ready && client !== null} onAttention={onAttention} />
        {selected && barSlot && createPortal(<FolderBar />, barSlot)}
        {task.phase !== "ready" && <p>{t(`tabs.phase.${task.phase}`)}</p>}
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] max-[720px]:grid-cols-1 max-[720px]:grid-rows-[minmax(18rem,3fr)_minmax(12rem,2fr)] max-[720px]:overflow-y-auto">
          <section className="min-h-0">
            <Chat
              client={ready ? (client ?? offline) : offline}
              composerId={initial ? "composer-input" : `composer-${task.task}`}
              interactive={ready && client !== null}
              taskScoped
              showStopHint={ready || task.phase === "stopped"}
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
  /** A create or close is waiting for its result. */
  inFlight: boolean;
  /** A preferences save is waiting for its result; it never counts as a create result. */
  saving?: boolean;
  startupFailures: TaskId[];
  pendingClose?: TaskId;
  acceptedCloses?: TaskId[];
  /** Send the create with the chosen folder (and Safety level, when the host has one); false when it could not be sent. */
  create: (options: CreateOptions) => boolean | void;
  /** The bridge's answer to the last command, and the work folders it offers. */
  outcome?: Outcome | null;
  recentFolders?: string[];
  close: (task: TaskId) => void;
  /** Rendered right after the strip (the management status line). */
  notice?: ReactNode;
};

export function ManagedDeck({ tasks, token, open, connected, inFlight, saving = false, startupFailures, pendingClose, acceptedCloses, create, close, notice, outcome = null, recentFolders = [] }: Props) {
  const { t } = useTranslation();
  const { section, show } = useSection();
  const safetyMode = useSafetyMode();
  const { preset } = useSafetyChoice();
  const modelChoice = useModelChoice();
  const [visible, setVisible] = useState<TaskStore | null>(null);
  const [dialog, setDialog] = useState(false);
  // A model refusal that arrives with no dialog open to explain it is shown here instead (until the next dialog).
  const [modelRefusedClosed, setModelRefusedClosed] = useState(false);
  const wasInFlight = useRef(false);
  // Set when this deck sent a create, so only that create's result can raise the refusal notice.
  const createSent = useRef(false);
  // New task and Close wait for any command, a preferences save included (one command at a time).
  const busy = inFlight || saving;
  const dialogOpen = useRef(false);
  dialogOpen.current = dialog;
  // Per-task attention, reported by each Panel. A stable callback that skips unchanged values, so a report never re-renders every Panel.
  const [attention, setAttention] = useState<Record<TaskId, Attention>>({});
  const onAttention = useCallback((id: TaskId, next: Attention | null) => {
    setAttention((all) => {
      if ((all[id] ?? null) === next) return all;
      const copy = { ...all };
      if (next === null) delete copy[id];
      else copy[id] = next;
      return copy;
    });
  }, []);
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const [requested, setRequested] = useState<TaskId | null>(null);
  const current = tasks.find((task) => task.task === requested) ?? tasks[0];
  const exitUnconfirmed = current?.phase === "unconfirmed" || current?.phase === "failed_unconfirmed";
  const empty = useRef<HTMLDivElement>(null);
  const newTask = useRef<HTMLButtonElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const previousSnapshot = useRef<{ tasks: ManagedTask[]; failures: TaskId[] }>({ tasks: [], failures: [] });
  const [failedNotices, setFailedNotices] = useState<TaskId[]>([]);
  const [removal, setRemoval] = useState({ sequence: 0, closed: 0, unlisted: 0 });
  const deferredRemoval = useRef<ManagedTask | undefined>(undefined);
  useEffect(() => {
    if (wasInFlight.current && !inFlight) {
      if (createSent.current && outcome === "model_not_offered" && !dialogOpen.current) setModelRefusedClosed(true);
      createSent.current = false;
    }
    wasInFlight.current = inFlight;
  }, [inFlight, outcome]);
  useEffect(() => { if (dialog) setModelRefusedClosed(false); }, [dialog]);
  function focusCurrent() {
    if (current) document.getElementById(`tab-${current.task}`)?.focus();
    else if (newTask.current && !newTask.current.disabled) newTask.current.focus();
    else empty.current?.focus();
  }
  // After the dialog closes without starting: "+" when it is usable, else the nearest focusable spot. Never the page.
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (dialog || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (newTask.current && !newTask.current.disabled) newTask.current.focus();
    else focusCurrent();
  });
  useLayoutEffect(() => {
    const previous = lastFocus.current;
    if (previous && (!previous.isConnected || previous.matches(":disabled") || (current && previous === empty.current)) &&
      (document.activeElement === document.body || document.activeElement === previous)) {
      focusCurrent();
    }
  });
  useEffect(() => {
    const previous = previousSnapshot.current;
    // Legacy snapshots may omit a previously reported marker. Remember it so
    // an unchanged history cannot resurrect a warning after a new startup.
    previousSnapshot.current = { tasks, failures: startupFailures.length ? startupFailures : previous.failures };
    const rowsChanged = previous.tasks.length !== tasks.length ||
      tasks.some((task) => !previous.tasks.some((old) => old.task === task.task && old.phase === task.phase));
    const wasFailed = (id: TaskId) => previous.failures.includes(id) ||
      previous.tasks.some((task) => task.task === id && startupFailed(task.phase));
    const reportedFailures = [...new Set([
      ...tasks.filter((task) => startupFailed(task.phase)).map((task) => task.task),
      ...startupFailures,
    ])].filter((id) => !wasFailed(id));
    const newStartup = tasks.some((task) =>
      (task.phase === "starting" || task.phase === "ready") &&
      !previous.tasks.some((old) => old.task === task.task));
    // A new startup supersedes warnings already shown. First observations in
    // that same snapshot still count, even if their rows were never seen.
    if (reportedFailures.length) {
      setFailedNotices((current) => {
        const retained = newStartup ? [] : current.filter((id) => !reportedFailures.includes(id));
        return [...retained, ...reportedFailures].slice(-2);
      });
    } else if (newStartup) {
      setFailedNotices([]);
    }
    const waiting = deferredRemoval.current;
    const removed = [...previous.tasks, ...(waiting ? [waiting] : [])].filter(({ task }) =>
      !wasFailed(task) && !startupFailures.includes(task) &&
      !tasks.some((present) => present.task === task));
    const wasClosing = ({ phase }: ManagedTask) => phase === "closing" || phase === "unconfirmed" || phase === "stopped";
    // A snapshot may remove the row before its correlated Close receipt arrives.
    deferredRemoval.current = removed.find((row) => row.task === pendingClose && !wasClosing(row));
    const settled = removed.filter((row) => row !== deferredRemoval.current);
    if (!rowsChanged && settled.length === 0) return;
    const closed = settled.filter((row) => wasClosing(row) || acceptedCloses?.includes(row.task)).length;
    setRemoval((event) => ({
      sequence: event.sequence + 1,
      closed,
      unlisted: settled.length - closed,
    }));
  }, [tasks, startupFailures, pendingClose, acceptedCloses]);

  // Sends a create with the folder plus this session's Safety (or the given one) and model, as the New task dialog does.
  function startIn(folder: string, sandbox?: SafetyChoice): boolean {
    const sent = create({
      folder,
      ...(safetyMode === "choose" && { sandbox: sandbox ?? preset }),
      ...(modelChoice.sendId !== null && { model: modelChoice.sendId }),
    }) !== false;
    if (sent) createSent.current = true;
    return sent;
  }
  // The task the Welcome starts (Get started with a picked folder) is shown once it appears.
  const follow = useRef<TaskId[] | null>(null);
  useEffect(() => {
    const known = follow.current;
    if (known === null) return;
    const added = tasks.find((task) => !known.includes(task.task));
    if (added) {
      follow.current = null;
      setRequested(added.task);
    } else if (!inFlight && outcome !== null && outcome !== "accepted") {
      follow.current = null;
    }
  }, [tasks, inFlight, outcome]);
  const welcomeStart = {
    available: connected && tasks.length < 2,
    start: (folder: string, sandbox: SafetyChoice | undefined) => {
      follow.current = tasks.map((task) => task.task);
      const sent = startIn(folder, sandbox);
      if (!sent) follow.current = null;
      return sent;
    },
  };

  const unlistedFailures = failedNotices.filter((id) =>
    !tasks.some((task) => task.task === id && startupFailed(task.phase)));

  return (
    <div className="flex flex-1 min-h-0 flex-col"
      onFocusCapture={(event) => { if (event.target instanceof HTMLElement) lastFocus.current = event.target; }}
      onBlurCapture={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) lastFocus.current = null;
      }}>
      <div className={STRIP}>
        <div role="tablist" aria-label={t("tabs.label")} className="flex gap-1">
          {tasks.map((task, index) => {
            const selected = current?.task === task.task;
            const marked = attention[task.task] ?? null;
            return (
              <button
                key={task.task}
                id={`tab-${task.task}`}
                type="button"
                role="tab"
                aria-controls={`panel-${task.task}`}
                aria-selected={selected}
                className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-sm motion-safe:transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${selected ? "bg-raised font-semibold text-fg shadow-[inset_0_-2px_0_hsl(var(--accent))]" : "text-muted hover:text-fg"}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => { setRequested(task.task); show("tasks"); }}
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
                  show("tasks");
                  document.getElementById(`tab-${next.task}`)?.focus();
                }}
              >
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${dotClass(marked, PHASE_DOT[task.phase])}`} />
                <TabLabel text={t("tabs.named", { number: index + 1 })} attention={marked} />
              </button>
            );
          })}
        </div>
        <button ref={newTask} data-task-action="new" type="button" title={t("tabs.new")}
          className="grid h-8 w-8 place-items-center rounded-full text-muted hover:bg-raised hover:text-fg disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
          disabled={!connected || busy || tasks.length >= 2} onClick={() => {
            // Leave Settings first so the task view is what the dialog opens over.
            flushSync(() => show("tasks"));
            setDialog(true);
          }}>
          <span aria-hidden="true">+</span>
          <span className="sr-only">{t("tabs.new")}</span>
        </button>
        {tasks.map((task, index) => (
          <button
            key={task.task}
            data-task-action="close"
            type="button"
            className="rounded-md px-2 py-1 text-xs text-muted hover:text-fg disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
            disabled={!connected || busy || (task.phase !== "ready" && task.phase !== "starting" && task.phase !== "stopped")}
            onClick={() => { flushSync(() => show("tasks")); focusCurrent(); close(task.task); }}
          >
            {t("tabs.close", { number: index + 1 })}
          </button>
        ))}
        <div ref={setBarSlot} className="ms-auto flex min-w-0 max-[720px]:min-w-[8rem] flex-1 justify-end" />
      </div>
      {/* Notice and live status stay outside TaskView so they remain visible and announced on Settings. */}
      {notice}
      {/* Always mounted: a region that appears already filled is often not announced. */}
      <p role="status" className={modelRefusedClosed ? "px-3 py-1 text-sm text-warn" : "sr-only"}>
        {modelRefusedClosed ? t("ai.error.model_not_offered") : ""}
      </p>
      <div role="status" aria-label={t("tabs.updates")} className="px-3 text-sm">
        {tasks.map((task, index) => (
          <p key={task.task} className={task.phase === "ready" ? "sr-only" : "text-warn"}>
            {t("tabs.task_status", { number: index + 1, status: t(`tabs.phase.${task.phase}`) })}
          </p>
        ))}
        {/* Only for a task the user is not looking at; the visible one announces through Chat. Keyed by kind: a change re-announces, no change does not. */}
        {tasks.map((task, index) => {
          const kind = attention[task.task];
          return kind && !(section === "tasks" && current?.task === task.task)
            ? <p key={`attention-${task.task}-${kind}`} className="sr-only">{t(`attention.announce.${kind}`, { number: index + 1 })}</p>
            : null;
        })}
        {exitUnconfirmed && (
          <p className="text-muted">
            {t(tasks.length > 1 ? "tabs.unconfirmed_hint" : "tabs.unconfirmed_quit_hint")}
          </p>
        )}
        {unlistedFailures.length > 0 && (
          <p key={unlistedFailures.join(",")} className="text-warn">
            {unlistedFailures.length === 1
              ? t("tabs.phase.failed")
              : t("tabs.startup_failures", { count: unlistedFailures.length })}
          </p>
        )}
        {(removal.closed > 0 || removal.unlisted > 0) && (
          <div key={removal.sequence}>
            {removal.closed > 0 && <p className="text-muted">{t("tabs.closed", { count: removal.closed })}</p>}
            {removal.unlisted > 0 && <p className="text-muted">{t("tabs.unlisted", { count: removal.unlisted })}</p>}
          </div>
        )}
      </div>
      <VisibleTask store={visible}>
      <TaskView className="flex min-h-0 flex-1 flex-col">
      <div ref={empty} hidden={!!current} role="group" aria-label={t("tabs.label")}
        tabIndex={-1} className="px-3 text-sm text-muted">
        {connected && !current && t("tabs.empty")}
      </div>
      {tasks.map((task) => (
        <Panel
          key={task.task}
          task={task}
          token={token}
          open={open}
          selected={current?.task === task.task}
          initial={task.request === null}
          barSlot={barSlot}
          onVisible={setVisible}
          onAttention={onAttention}
        />
      ))}
      </TaskView>
      {/* First launch only: reads the launch task's folder, so it sits inside the visible task's owner. */}
      <Welcome folderStart={welcomeStart} />
      </VisibleTask>
      {dialog && (
        <NewTaskDialog
          recent={recentFolders}
          inFlight={inFlight}
          outcome={outcome}
          start={(folder) => startIn(folder)}
          openSettings={() => { setDialog(false); show("settings", { focusHeading: true }); }}
          openAiServices={() => { setDialog(false); show("ai_services", { focusHeading: true }); }}
          close={(accepted) => {
            // After a cancel the "+" button gets focus back (once the dialog's inert backdrop is gone);
            // after an accepted start the focus recovery above moves it to the new task.
            restoreFocus.current = !accepted;
            setDialog(false);
          }}
        />
      )}
    </div>
  );
}
