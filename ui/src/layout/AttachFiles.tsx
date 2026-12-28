import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { attachFiles, onFileDrag, type AttachedFile, type AttachSource } from "../bridge/attach";
import { hasNativePicker } from "../bridge/desktop";
import type { FolderOutcome } from "../bridge/manager-client";
import { spoofable } from "../bridge/management";
import { MAX_FILES } from "../chat/files-prompt";
import { plainText } from "../i18n/plain";
import { Button, FOCUS_INSET } from "../ui/Button";
import { DropSurface } from "../ui/DropSurface";
import { FileChip } from "../ui/FileChip";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { Notice } from "../ui/Notice";
import { TipButton } from "../ui/Tooltip";
import { basename, createErrorKey } from "./folder";
import { otherModalOpen } from "./Palette";

/** The files waiting in one composer, and the task folder their names are relative to. */
export type Attachments = { folder: string | null; files: readonly AttachedFile[] };
export const NO_ATTACHMENTS: Attachments = { folder: null, files: [] };
const NO_FILES: readonly AttachedFile[] = [];

/** What the last "Add files" refused, as counts (never a name). */
type Refused = { folder: string; pictures: number; outside: number; unusable: number; over: number; problem: "failed" | "wait" | FolderOutcome | null };
const nothing = (folder: string): Refused => ({ folder, pictures: 0, outside: 0, unusable: 0, over: 0, problem: null });

/** One notice above the message box; each is closed on its own. */
type NoticeKey = "failed" | "wait" | FolderOutcome | "picture" | "outside" | "unusable" | "limit";
const COUNT_OF = { picture: "pictures", outside: "outside", unusable: "unusable", limit: "over" } as const;
function without(refused: Refused, key: NoticeKey): Refused | null {
  const next = key === refused.problem ? { ...refused, problem: null } : { ...refused, [COUNT_OF[key as keyof typeof COUNT_OF]]: 0 };
  return next.problem !== null || next.pictures + next.outside + next.unusable + next.over > 0 ? next : null;
}

export type Attach = ReturnType<typeof useAttachments>;

/**
 * One composer's added files. `folder` is the task's (names belong to it: under another folder they are not shown and not
 * sent). `active`: this composer is on screen, so a drop on the window is for it. `disabled`: nothing can be added now.
 */
export function useAttachments({ folder, value, onChange, active, disabled, message: shared }: {
  folder: string | null;
  value: Attachments;
  onChange: (next: Attachments) => void;
  active: boolean;
  disabled: boolean;
  /** For a composer that can be unmounted while a dialog is open (Home): its owner keeps the message count. */
  message?: { current: number };
}) {
  const available = hasNativePicker();
  const usable = folder !== null && folder !== "";
  const files = usable && value.folder === folder ? value.files : NO_FILES;
  // Files added for another folder: kept, not shown and not sent, and said so.
  const elsewhere = value.files.length > 0 && value.folder !== null && value.folder !== folder ? { folder: value.folder, count: value.files.length } : null;
  const [refused, setRefused] = useState<Refused | null>(null);
  const [dragging, setDragging] = useState(false);
  // Said once to screen readers after files arrive; the number is this addition's.
  const [added, setAdded] = useState(0);
  const now = useRef({ folder, files, disabled });
  now.current = { folder, files, disabled };
  // The request in flight; `null` when none is. `message` moves on when the message the files were for is gone.
  const asking = useRef<symbol | null>(null);
  const own = useRef(0);
  const message = shared ?? own;
  const forget = () => {
    message.current += 1;
    asking.current = null;
    setRefused(null);
    setAdded(0);
  };

  const add = async (source: AttachSource) => {
    const at = now.current.folder;
    if (!available || at === null || at === "" || now.current.disabled || asking.current !== null) return;
    const request = Symbol();
    const forMessage = message.current;
    asking.current = request;
    setRefused(null);
    setAdded(0);
    let result: Awaited<ReturnType<typeof attachFiles>>;
    try {
      result = await attachFiles(at, source);
    } finally {
      if (asking.current === request) asking.current = null;
    }
    // Sent meanwhile, or the folder changed while the dialog was open: these names are not for what is here now.
    if (message.current !== forMessage || now.current.folder !== at || result.kind === "cancelled") return;
    if (result.kind !== "found") {
      setRefused({ ...nothing(at), problem: result.kind === "folder" ? result.code : result.kind });
      return;
    }
    const held = now.current.files;
    const fresh = result.files.filter((file, i) => ![...held, ...result.files.slice(0, i)].some((other) => other.name === file.name));
    const taken = fresh.slice(0, Math.max(0, MAX_FILES - held.length));
    if (taken.length > 0) onChange({ folder: at, files: [...held, ...taken] });
    setAdded(taken.length);
    const over = fresh.length - taken.length + result.over;
    if (result.pictures + result.outside + result.unusable + over > 0) {
      setRefused({ folder: at, pictures: result.pictures, outside: result.outside, unusable: result.unusable, over, problem: null });
    }
  };
  const addNow = useRef(add);
  addNow.current = add;

  const listening = available && active && usable && !disabled;
  useEffect(() => {
    if (!listening) return;
    const stop = onFileDrag((what) => {
      // The command palette is a modal too: nothing is added behind it.
      const covered = otherModalOpen() || document.querySelector("[data-palette]") !== null;
      setDragging(what === "enter" && !covered);
      if (what === "drop" && !covered) void addNow.current("drop");
    });
    return () => { stop(); setDragging(false); };
  }, [listening]);

  return {
    available,
    folder,
    files,
    elsewhere: available ? elsewhere : null,
    removeElsewhere: () => onChange(NO_ATTACHMENTS),
    disabled,
    dragging,
    added,
    refused: refused !== null && refused.folder === folder ? refused : null,
    add: () => void add("dialog"),
    remove: (name: string) => {
      setAdded(0);
      onChange({ folder, files: files.filter((file) => file.name !== name) });
    },
    /** The message was sent: a slower answer is not for the next one. */
    forget,
    /** As `forget`, and takes the files out too. */
    clear: () => {
      forget();
      onChange(NO_ATTACHMENTS);
    },
    dismiss: (key: NoticeKey) => setRefused((held) => (held === null ? null : without(held, key))),
  };
}

/** For a composer whose chip row is drawn by its parent (the task chat's `bar`). */
export const AttachContext = createContext<Attach | null>(null);

/** "Add files", in the composer's chip row. Not drawn without the desktop's file dialog. */
export function AttachButton({ attach }: { attach: Attach }) {
  const { t } = useTranslation();
  if (!attach.available) return null;
  const reason = attach.folder === null || attach.folder === "" ? t("home.reason.no_folder") : attach.disabled ? t("attach.unavailable") : null;
  return (
    <TipButton data-attach label={t("attach.hint")} side="above-start" reason={reason} onActivate={attach.add}
      className={`inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-12.5 font-semibold text-text2 hover:bg-ctl-h hover:text-fg aria-disabled:cursor-not-allowed aria-disabled:text-muted aria-disabled:hover:bg-transparent ${FOCUS_INSET}`}>
      <Icon name="clip" size={14} />
      {t("attach.add")}
    </TipButton>
  );
}

export function TaskAttachButton() {
  const attach = useContext(AttachContext);
  return attach === null ? null : <AttachButton attach={attach} />;
}

/** One added file as a chip: "Name only" when chela cannot read inside it, and remove when `onRemove` is given. */
function AddedFile({ file, onRemove }: { file: AttachedFile; onRemove?: () => void }) {
  const { t } = useTranslation();
  const tag = file.nameOnly ? t("attach.name_only") : undefined;
  return onRemove
    ? <FileChip name={file.name} tag={tag} onRemove={onRemove} removeLabel={plainText(t("attach.remove", { name: file.name }))} />
    : <FileChip name={file.name} tag={tag} />;
}

/** The files at the top of the message box, with what will happen to them. */
export function FileChips({ attach, compact = false }: { attach: Attach; /** An approval is waiting: only the number of files stays. */ compact?: boolean }) {
  const { t } = useTranslation();
  const list = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const lineId = useId();
  // Removing a chip would drop focus to the page: it goes to the next one, or back to "Add files".
  const remove = (name: string, index: number) => {
    const box = list.current?.closest("[data-composer]");
    attach.remove(name);
    requestAnimationFrame(() => {
      const left = box?.querySelectorAll<HTMLElement>("[data-file-remove]") ?? [];
      (left[Math.min(index, left.length - 1)] ?? box?.querySelector<HTMLElement>("[data-attach]"))?.focus();
    });
  };
  const { elsewhere } = attach;
  const removeElsewhere = () => {
    const box = line.current?.closest("[data-composer]");
    attach.removeElsewhere();
    requestAnimationFrame(() => box?.querySelector<HTMLElement>("[data-attach]")?.focus());
  };
  const held = elsewhere && plainText(t("attach.elsewhere", { count: elsewhere.count, folder: spoofable(elsewhere.folder) ? t("attach.other_folder") : basename(elsewhere.folder) }));
  return (
    <>
      {/* The sentence's region stays mounted, so a folder change that holds files back is announced. */}
      <div ref={line} data-held-elsewhere={elsewhere ? true : undefined} className={elsewhere ? "flex items-center gap-2 px-1 text-xs text-muted" : "sr-only"}>
        <span id={lineId} role="status" className={elsewhere ? "min-w-0 flex-1 [overflow-wrap:anywhere]" : undefined}>{held}</span>
        {elsewhere && <Button type="button" variant="secondary" size="sm" aria-describedby={lineId} onClick={removeElsewhere}>{t("attach.elsewhere_remove")}</Button>}
      </div>
      {/* Always mounted, so what was added is announced. */}
      <p role="status" className="sr-only">{attach.added > 0 ? t("attach.added", { count: attach.added }) : ""}</p>
      {attach.available && attach.files.length > 0 && (
        <div ref={list} data-attached className="flex flex-col gap-1 px-1 pb-0.5">
          <ul aria-label={t("attach.list")} className={`m-0 ${compact ? "hidden" : "flex"} max-h-[4.75rem] list-none flex-wrap items-center gap-1.5 overflow-y-auto p-0`}>
            {attach.files.map((file, index) => <AddedFile key={file.name} file={file} onRemove={() => remove(file.name, index)} />)}
          </ul>
          {/* The count says there are more than the list shows. */}
          <p className="m-0 text-xs text-muted"><span data-file-count className="font-semibold">{t("attach.count", { count: attach.files.length })}</span>{!compact && <> · {t("attach.note")}</>}</p>
          {!compact && attach.files.some((file) => file.nameOnly) && <p className="m-0 text-xs text-warn">{t("attach.name_only_long")}</p>}
        </div>
      )}
    </>
  );
}

/** The files a message carried (or carries, on a "not sent" card: give its own `label`), above its text. */
export function SentFiles({ files, label }: { files: readonly AttachedFile[]; label?: string }) {
  const { t } = useTranslation();
  return (
    <ul aria-label={label ?? t("attach.sent_list")} data-sent-files className="m-0 mb-2 flex list-none flex-wrap gap-1.5 whitespace-normal p-0">
      {files.map((file) => <AddedFile key={file.name} file={file} />)}
    </ul>
  );
}

/** What was not added, and why, above the message box. */
export function AttachNotices({ attach }: { attach: Attach }) {
  const { t } = useTranslation();
  const region = useRef<HTMLDivElement>(null);
  const { refused, folder } = attach;
  const name = folder === null ? "" : spoofable(folder) ? t("attach.this_folder") : basename(folder);
  const notices = refused === null ? [] : [
    refused.problem !== null && { key: refused.problem, title: t(refused.problem === "wait" ? "newtask.picker_wait" : refused.problem === "failed" ? "attach.failed" : createErrorKey(refused.problem)!), body: null },
    refused.pictures > 0 && { key: "picture" as const, title: t("attach.picture_title"), body: t("attach.picture_body", { count: refused.pictures }) },
    refused.outside > 0 && { key: "outside" as const, title: t("attach.outside_title", { folder: name }), body: t("attach.outside_body", { count: refused.outside, folder: name }) },
    refused.unusable > 0 && { key: "unusable" as const, title: t("attach.unusable_title"), body: t("attach.unusable_body", { count: refused.unusable }) },
    refused.over > 0 && { key: "limit" as const, title: t("attach.limit_title", { max: MAX_FILES }), body: t("attach.limit_body", { count: refused.over }) },
  ].filter((notice) => notice !== false);
  // Closing a notice removes its button: focus goes to the next notice's, or back to this composer's "Add files".
  // Only while the focus is still where closing left it: someone already typing elsewhere keeps it.
  const dismiss = (key: NoticeKey, index: number, button: HTMLElement) => {
    attach.dismiss(key);
    requestAnimationFrame(() => {
      if (document.activeElement !== button && document.activeElement !== document.body) return;
      const left = region.current?.querySelectorAll<HTMLElement>("[data-attach-dismiss]") ?? [];
      let target = left[Math.min(index, left.length - 1)];
      for (let box = region.current?.parentElement; !target && box; box = box.parentElement) {
        target = box.querySelector<HTMLElement>("[data-attach]") ?? undefined;
      }
      target?.focus();
    });
  };
  return (
    // Always mounted: a region that appears already filled is often not announced.
    <div ref={region} role="status" data-attach-notices className={notices.length === 0 ? "sr-only" : "flex max-h-36 min-h-14 flex-col gap-2 overflow-y-auto [@media(max-height:700px)]:max-h-28"}>
      {notices.map(({ key, title, body }, index) => (
        <Notice key={key} tone="warn" data-attach-notice={key} title={title}
          action={<IconButton data-attach-dismiss aria-label={t("attach.dismiss")} onClick={(event) => dismiss(key, index, event.currentTarget)}><Icon name="x" size={14} /></IconButton>}>
          {body !== null && <p className="m-0 text-text2">{body}</p>}
        </Notice>
      ))}
    </div>
  );
}

/** Shown while files are dragged over the window, over the area whose composer would take them. */
export function DropOverlay({ attach }: { attach: Attach }) {
  const { t } = useTranslation();
  if (!attach.dragging || attach.folder === null) return null;
  const folder = spoofable(attach.folder) ? t("attach.this_folder") : basename(attach.folder);
  return <DropSurface data-drop className="absolute inset-2 z-40" title={t("attach.drop_title")} hint={t("attach.drop_sub", { folder, max: MAX_FILES })} />;
}
