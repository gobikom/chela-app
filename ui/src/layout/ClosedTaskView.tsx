import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedMessage, ClosedTask } from "../bridge/closed-tasks";
import { Markdown } from "../chat/Markdown";
import { lexReply, MD_MAX_CHARS } from "../chat/markdown-reply";
import { unsafeName } from "./drawable";
import { otherModalOpen } from "./Palette";
import { isTypingIme } from "./shortcuts";
import { useTabTitle } from "./TaskStatus";

const noMatches: never[] = [];
const noCopy = () => () => {};

function Bubble({ message }: { message: ClosedMessage }) {
  const { t } = useTranslation();
  const assistant = message.role === "assistant";
  // The same safe renderer as a live reply; a reply it cannot draw is plain text.
  const tree = useMemo(() => assistant && message.text.length <= MD_MAX_CHARS ? lexReply(message.text) : null, [assistant, message.text]);
  return (
    <li data-closed-message={message.role} className="flex flex-col gap-1 rounded-2xl border border-line bg-card px-3.5 py-2.5 text-14">
      <span className="text-xs font-semibold text-muted">{t(assistant ? "chat.chela" : "chat.you")}</span>
      {tree ? <Markdown tree={tree} matches={noMatches} activeIndex={undefined} activeRef={{ current: null }} beginCopy={noCopy} />
        : <p style={{ whiteSpace: "pre-line" }}>{message.text}</p>}
      {message.incomplete === true && <p className="text-xs text-warn">{t(message.text === "" ? "chat.incomplete_empty" : "chat.incomplete")}</p>}
      {message.promptStatus && <p className="text-xs text-muted">{t(`chat.prompt_${message.promptStatus}`)}</p>}
    </li>
  );
}

/**
 * A closed task's chat, read-only (#348): no composer, no approvals, no activity. Back / Esc returns to Home; Save and
 * Remove are the only actions. The heading takes focus when the view opens.
 */
export function ClosedTaskView({ task, onBack, onSave, onRemove }: {
  task: ClosedTask; onBack: () => void; onSave: (task: ClosedTask) => void; onRemove: (task: ClosedTask) => void;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [task.id]);
  // Esc is Back from anywhere (focus may be on the body), unless a popover, dialog, menu or the palette owns the key.
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isTypingIme(event)) return;
      if (otherModalOpen() || document.querySelector("[data-palette]") !== null) return;
      event.preventDefault();
      back.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const tabTitle = useTabTitle();
  const name = task.name !== null && !unsafeName(task.name) ? task.name : null;
  const folder = task.folder !== null && !unsafeName(task.folder) ? task.folder : null;
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto" data-closed-view>
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4 px-8 pb-16 pt-8">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-closed-back onClick={onBack}
            className="rounded-lg px-2.5 py-1.5 text-13 text-muted hover:bg-ctl hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
            {t("closed.back")}
          </button>
        </div>
        <div className="flex min-w-0 flex-col">
          <h1 ref={heading} tabIndex={-1} className="h1 outline-none">{t("closed.title", { number: task.number })}</h1>
          {(name ?? folder) !== null && <span className="min-w-0 truncate text-13 text-muted" title={tabTitle(task.number, folder, name, true)}><bdi dir="auto">{name ?? folder}</bdi></span>}
        </div>
        <div className="flex flex-wrap gap-2">
          {task.messages !== null && (
            <button type="button" data-closed-save onClick={() => onSave(task)}
              className="rounded-lg border border-control bg-ctl px-3 py-1.5 text-13 text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
              {t("closed.save")}
            </button>
          )}
          <button type="button" data-closed-remove onClick={() => onRemove(task)}
            className="rounded-lg border border-control bg-ctl px-3 py-1.5 text-13 text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
            {t("closed.remove")}
          </button>
        </div>
        {task.messages === null
          ? <p className="rounded-2xl border border-line bg-card px-3.5 py-3 text-13 text-muted" data-closed-too-long>{t("closed.too_long")}</p>
          : <ul aria-label={t("closed.log")} className="m-0 flex list-none flex-col gap-2.5 p-0">{task.messages.map((message) => <Bubble key={message.id} message={message} />)}</ul>}
      </div>
    </div>
  );
}
