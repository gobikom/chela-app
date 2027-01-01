import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { continueInfo, type ContinueInfo } from "../bridge/chat-history";
import type { ClosedTask } from "../bridge/closed-tasks";
import type { ContinueFailed, ManagedTask, TaskId } from "../bridge/management";
import type { CreateOptions, Outcome } from "../bridge/manager-client";
import type { TaskStore } from "../bridge/store";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Icon } from "../ui/icons";
import { Notice } from "../ui/Notice";
import { unsafeName } from "./drawable";
import { createErrorKey } from "./folder";
import { useSendReason } from "./send-reason";

/**
 * "Continue this chat": chela carries a kept chat on with its own memory of it. The page asks by history id only; the
 * desktop holds chela's id and the folder, checks them again and starts chela. It stays one chat: the task that carries
 * it on shows the earlier messages, its row is not offered again while it is open, and closing it writes one row.
 */
type Pending = {
  row: TaskId;
  history: string;
  /** The kept chat's own name and number, so the continued task keeps them. */
  number: number;
  name: string | null;
  folder: string | null;
  messages: NonNullable<ClosedTask["messages"]>;
  request: string | null;
  task: TaskId | null;
  /** Refusals already listed when this was pressed: they are not about this press. */
  before: ReadonlySet<TaskId>;
  /** The create's answer is still to come. */
  waiting: boolean;
  /** The task list as it was when the create was accepted. */
  acceptedAt: readonly ManagedTask[] | null;
};
type Result =
  | { history: string; kind: "unknown" | "in_use"; copy: boolean }
  | { history: string; kind: "error"; key: string };

export type ContinueChat = {
  /** The footer of the viewed chat; `undefined`: it has nothing to carry on (today's copy box as it is). */
  footer: ((copy: ReactNode) => ReactNode) | undefined;
  /** Rows of chats that are open again: not listed while their task is. */
  open: ReadonlySet<string>;
  /** The history id a task carries on, known before the task says so itself. */
  historyOf: (task: TaskId) => string | undefined;
  /** The row whose chat is being started: it cannot be removed until that is over. */
  startingRow: TaskId | null;
};

export function useContinueChat(input: {
  viewed: ClosedTask | null;
  /** The desktop keeps history here. */
  kept: boolean;
  tasks: readonly ManagedTask[];
  inFlight: boolean;
  outcome: Outcome | null;
  failed: readonly ContinueFailed[] | undefined;
  connected: boolean;
  busy: boolean;
  stores: ReadonlyMap<TaskId, TaskStore>;
  /** Sends the create with the app's usual Safety, model and Ask choices. False: nothing went out. */
  create: (options: Pick<CreateOptions, "continueChat" | "onRequest">) => boolean;
  /** The create with this request id went out: its task stays behind the chat's page until it is ready. */
  onHold: (request: string | null) => void;
  /** The chat's checked folder chip, or null when it must not be prefilled. */
  onChip: (row: TaskId, chip: string | null, outsideHome: boolean) => void;
  /** The new task exists (its tab may be named) and, later, is ready to type in. */
  onTask: (task: TaskId, folder: string | null, kept: { number: number; name: string | null }) => void;
  onReady: (task: TaskId, row: TaskId) => void;
  /** It failed, and the person may not be on the chat's page to see it there. */
  onStartError: (key: "home.not_started" | "resume.not_continued", row: TaskId) => void;
}): ContinueChat {
  const { viewed, kept, tasks, inFlight, outcome, failed, connected, busy, stores, create, onHold, onChip, onTask, onReady, onStartError } = input;
  const history = kept && viewed?.source === "closed" ? viewed.historyId : undefined;
  const [info, setInfo] = useState<{ history: string; value: ContinueInfo } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const pressed = useRef(false);
  // By history id, so what happened to one chat is still there when the person comes back to it.
  const [results, setResults] = useState<Readonly<Record<string, Result | null>>>({});
  const setResult = useCallback((of: string, next: Result | null) => setResults((all) => ({ ...all, [of]: next })), []);
  const [carried, setCarried] = useState<Readonly<Record<TaskId, string>>>({});
  const row = viewed?.id;
  const known = info !== null && info.history === history ? info.value : null;
  useEffect(() => { if (row !== undefined && known !== null) onChip(row, known.chip, known.outsideHome === true); }, [row, known, onChip]);

  useEffect(() => {
    setInfo(null);
    if (history === undefined) return;
    let live = true;
    void continueInfo(history).then((value) => { if (live) setInfo({ history, value }); });
    return () => { live = false; };
  }, [history]);

  const settle = useCallback((next: Pending | null) => {
    if (next === null) pressed.current = false;
    setPending(next);
  }, []);

  function press() {
    // One press, one chela: the ref holds before the screen shows that it is starting.
    if (pressed.current || !viewed || history === undefined || !viewed.messages) return;
    pressed.current = true;
    setResult(history, null);
    let request: string | null = null;
    const next: Pending = {
      row: viewed.id, history, number: viewed.number, name: viewed.name, folder: info?.value.folder ?? viewed.folder, messages: viewed.messages,
      request: null, task: null, before: new Set((failed ?? []).map((f) => f.task)), waiting: true, acceptedAt: null,
    };
    const sent = create({ continueChat: history, onRequest: (id) => { request = id; } });
    if (!sent) { pressed.current = false; return; }
    onHold(request);
    setPending({ ...next, request });
  }

  // The create was not taken: ask the desktop why, rather than guess from the word.
  const sawInFlight = useRef(false);
  useEffect(() => {
    if (!pending?.waiting) { sawInFlight.current = false; return; }
    if (inFlight) { sawInFlight.current = true; return; }
    if (pending.task !== null || !sawInFlight.current || outcome === null) return;
    sawInFlight.current = false;
    if (outcome === "accepted" || outcome === "duplicate") {
      settle({ ...pending, waiting: false, acceptedAt: tasks });
      return;
    }
    // The link dropped before the answer: it may have started. The task list after the reconnect tells.
    if (outcome === "unknown" && !connected) {
      settle({ ...pending, waiting: false, acceptedAt: tasks });
      return;
    }
    const { history: chat, row } = pending;
    settle(null);
    void continueInfo(chat).then((value) => {
      setInfo({ history: chat, value });
      const key = createErrorKey(outcome);
      // It could be carried on a moment ago and no longer can: another window took it.
      const result: Result | null = value.state === "gone" ? { history: chat, kind: "unknown", copy: false }
        : value.state === "no" ? { history: chat, kind: "in_use", copy: false }
          : key === null ? null : { history: chat, kind: "error", key };
      setResult(chat, result);
      // Said to someone who has left the chat's page, too.
      if (result !== null) onStartError("resume.not_continued", row);
    });
  }, [pending, inFlight, outcome, connected, tasks, settle, setResult, onStartError]);

  // Accepted, and the task is gone: said on the chat's page, and on Home for someone who left it.
  const notStarted = useCallback((of: Pending) => {
    setResult(of.history, { history: of.history, kind: "error", key: "home.not_started" });
    onStartError("home.not_started", of.row);
  }, [onStartError, setResult]);

  // Follow the task this press started, matched by its request id.
  useEffect(() => {
    if (!pending) return;
    const row = tasks.find((task) => pending.request !== null && task.request === pending.request);
    const id = pending.task ?? row?.task ?? null;
    const why = failed?.find((f) => (id === null ? !pending.before.has(f.task) : f.task === id));
    if (why) {
      // The host already owns teardown. A listed failed task is an observation, not a closable task.
      setResult(pending.history, { history: pending.history, kind: why.reason, copy: false });
      onStartError("resume.not_continued", pending.row);
      settle(null);
      return;
    }
    if (row && pending.task === null) {
      onTask(row.task, pending.folder, { number: pending.number, name: pending.name });
      setCarried((all) => ({ ...all, [row.task]: pending.history }));
      settle({ ...pending, task: row.task, waiting: false });
      return;
    }
    if (pending.task !== null) {
      const current = tasks.find((task) => task.task === pending.task);
      if (!current) {
        notStarted(pending);
        settle(null);
      } else if (current.phase === "ready") {
        stores.get(current.task)?.getState().seed(pending.messages);
        onReady(current.task, pending.row);
        settle(null);
      } else if (current.phase !== "starting") {
        // Any other failed start: the task's own panel already says what happened.
        onReady(current.task, pending.row);
        settle(null);
      }
      return;
    }
    if (pending.acceptedAt !== null && tasks !== pending.acceptedAt) {
      notStarted(pending);
      settle(null);
    }
  }, [pending, tasks, failed, stores, onTask, onReady, onStartError, notStarted, settle, setResult]);

  const open = new Set<string>();
  for (const task of tasks) {
    const chat = carried[task.task] ?? stores.get(task.task)?.getState().taskInfo?.historyId;
    if (chat !== undefined) open.add(chat);
  }

  const starting = pending !== null && viewed !== null && pending.row === viewed.id;
  const said = history === undefined ? null : results[history] ?? null;
  const footer = history === undefined || viewed === null ? undefined : (copy: ReactNode) => (
    <ContinueFooter
      copy={copy}
      info={known}
      starting={starting}
      folderNotice={known === null || known.state === "no" || known.chip !== null ? null
        : known.outsideHome ? "resume.folder_outside_home" : "resume.folder_gone"}
      result={said}
      folder={known?.folder ?? null}
      connected={connected}
      busy={busy || pending !== null}
      full={tasks.length >= 2}
      onPress={press}
      onCopy={() => { if (said !== null && said.kind !== "error") setResult(said.history, { ...said, copy: true }); }}
    />
  );
  return { footer, open, historyOf: (task) => carried[task], startingRow: pending?.row ?? null };
}

function ContinueFooter({ copy, info, starting, folderNotice, result, folder, connected, busy, full, onPress, onCopy }: {
  copy: ReactNode;
  info: ContinueInfo | null;
  starting: boolean;
  /** The chat's own folder cannot start a task: the copy box shows another one, and says so. */
  folderNotice: "resume.folder_outside_home" | "resume.folder_gone" | null;
  result: Result | null;
  folder: string | null;
  connected: boolean;
  busy: boolean;
  full: boolean;
  onPress: () => void;
  onCopy: () => void;
}) {
  const { t } = useTranslation();
  // The reasons a new task cannot start now, without the ones about a message or a folder to pick.
  const reason = useSendReason({ connected, full, busy, sending: false, folder: "-", text: "-" });
  const gone = result?.kind === "unknown" || (result === null && info?.state === "gone");
  const inUse = result?.kind === "in_use";
  const chosen = inUse && result.copy;
  const box = useRef<HTMLDivElement>(null);
  // "Start a copy instead" takes its button away with it: the message box of the copy gets the focus.
  useEffect(() => { if (chosen) box.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus(); }, [chosen]);
  const bar = !gone && !inUse && (starting || info?.state === "yes");
  const refusal = starting || chosen ? null : gone && result !== null ? "gone" : inUse ? "in_use" : null;
  // The control that had the focus goes away when a press starts or is refused. It moves to what stands in its place,
  // and only from there: a person who has moved on keeps their focus.
  const held = useRef(false);
  useLayoutEffect(() => {
    const at = document.activeElement;
    const lost = at === null || at === document.body || (at !== null && box.current?.contains(at) === true);
    const wanted = refusal === "in_use" ? "[data-resume-retry]" : refusal === "gone" ? "[data-continue] textarea" : starting && held.current ? "[data-resume-continue]" : null;
    held.current = starting || refusal !== null;
    if (wanted !== null && lost) box.current?.querySelector<HTMLElement>(wanted)?.focus();
  }, [refusal, starting]);
  return (
    <div ref={box} className="flex flex-col gap-2" data-resume={starting ? "starting" : gone ? "gone" : inUse ? "in_use" : info?.state ?? "asking"}>
      {/* Always mounted, so a notice that appears is announced. */}
      <div aria-live="polite" className="flex flex-col gap-2 empty:hidden">
        {gone && !starting && (
          <Notice tone="info" title={t("resume.gone_title")} data-resume-notice="gone">
            <p className="m-0 text-text2">{t("resume.gone_body")}</p>
          </Notice>
        )}
        {inUse && !starting && (
          <Notice tone="warn" title={t("resume.busy_title")} data-resume-notice="in_use">
            <p className="m-0 text-text2">{t("resume.busy_body")}</p>
            {!chosen && (
              <>
                <p className="m-0 text-text2">{t("resume.busy_copy_note")}</p>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <Button variant="primary" size="sm" data-resume-retry aria-disabled={reason !== null || undefined} title={reason ?? undefined} onClick={() => { if (reason === null) onPress(); }}>{t("resume.retry")}</Button>
                  <Button variant="secondary" size="sm" data-resume-copy onClick={onCopy}>{t("resume.copy")}</Button>
                </div>
              </>
            )}
          </Notice>
        )}
      </div>
      {(bar || (inUse && starting)) && (
        <Card pad="sm" data-resume-bar className="flex flex-wrap items-center gap-3">
          <span aria-hidden="true" className="shrink-0 text-ok"><Icon name="check" size={16} /></span>
          <div className="flex min-w-0 flex-1 basis-64 flex-col [overflow-wrap:anywhere]">
            <span className="text-sm font-semibold text-fg">{t("resume.title")}</span>
            <span className="text-13 text-text2">{folder !== null && !unsafeName(folder) ? t("resume.body", { folder }) : t("resume.body_no_folder")}</span>
          </div>
          <Button variant="primary" data-resume-continue aria-disabled={starting || reason !== null || undefined} title={starting ? undefined : reason ?? undefined}
            onClick={() => { if (!starting && reason === null) onPress(); }}>{starting ? t("resume.starting") : t("resume.button")}</Button>
        </Card>
      )}
      <p role={result?.kind === "error" ? "alert" : "status"} className={result?.kind === "error" ? "m-0 text-sm text-warn" : !starting && bar && reason !== null ? "m-0 text-13 text-muted" : "sr-only"}>
        {result?.kind === "error" ? t(result.key) : bar && !starting && reason !== null ? reason : starting ? t("resume.starting") : ""}
      </p>
      {/* Until the desktop has answered, nothing: a box that is swapped away under the person's typing would lose it. */}
      {!starting && (gone || chosen || (!inUse && info?.state === "no")) && (
        <>
          {folderNotice !== null && (
            <p className="m-0 text-13 text-warn" data-resume-folder-gone={folderNotice === "resume.folder_gone" ? "" : undefined}
              data-resume-folder-outside-home={folderNotice === "resume.folder_outside_home" ? "" : undefined}>{t(folderNotice)}</p>
          )}
          {copy}
        </>
      )}
    </div>
  );
}
