import { createContext, useContext, useEffect, useId, useRef, useState, type ClipboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { attachFiles, clipboardFiles, isImageAttachment, MAX_PASTE_BATCH_BYTES, MAX_PASTE_BYTES, onFileDrag, picturePreview, REFUSALS, type AttachedFile, type AttachRequest, type AttachSource, type PendingTextFile, type Refusal, type RefusalCounts } from "../bridge/attach";
import { hasNativePicker } from "../bridge/desktop";
import type { FolderOutcome } from "../bridge/manager-client";
import { spoofable } from "../bridge/management";
import { MAX_FILES } from "../chat/files-prompt";
import { plainText } from "../i18n/plain";
import { Button, FOCUS_INSET } from "../ui/Button";
import { Card } from "../ui/Card";
import { Dialog } from "../ui/Dialog";
import { DropSurface } from "../ui/DropSurface";
import { FileChip, SentPictureTile } from "../ui/FileChip";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { Notice } from "../ui/Notice";
import { TipButton } from "../ui/Tooltip";
import { basename, createErrorKey } from "./folder";
import { modelLabel } from "./model-choice";
import { otherModalOpen } from "./Palette";

/** The files waiting in one composer, and the task folder their names are relative to. */
export type Attachments = { folder: string | null; files: readonly AttachedFile[]; scope?: string };
export const NO_ATTACHMENTS: Attachments = { folder: null, files: [] };
const NO_FILES: readonly AttachedFile[] = [];

/** What the last "Add files" refused, as counts (never a name). */
type Refused = { folder: string; pictures: number; outside: number; unusable: number; over: number; expired: boolean; reasons: RefusalCounts; problem: "failed" | "wait" | FolderOutcome | null };
const nothing = (folder: string): Refused => ({ folder, pictures: 0, outside: 0, unusable: 0, over: 0, expired: false, reasons: {}, problem: null });

/** One notice above the message box; each is closed on its own. */
type NoticeKey = "failed" | "wait" | "expired" | FolderOutcome | "picture" | "outside" | "unusable" | "limit" | Refusal;
const COUNT_OF = { picture: "pictures", outside: "outside", unusable: "unusable", limit: "over" } as const;
const hasRefusals = (r: Refused) => r.problem !== null || r.expired || r.pictures + r.outside + r.unusable + r.over > 0 || REFUSALS.some((key) => r.reasons[key]);
function without(refused: Refused, key: NoticeKey): Refused | null {
  const next = { ...refused };
  if (key === next.problem) next.problem = null;
  else if (key === "expired") next.expired = false;
  else if (key === "picture" || key === "outside" || key === "unusable" || key === "limit") next[COUNT_OF[key]] = 0;
  else next.reasons = { ...next.reasons, [key]: 0 };
  return hasRefusals(next) ? next : null;
}

export type Attach = ReturnType<typeof useAttachments>;

/**
 * One composer's added files. `folder` is the task's (names belong to it: under another folder they are not shown and not
 * sent). `active`: this composer is on screen, so a drop on the window is for it. `disabled`: nothing can be added now.
 */
export function useAttachments({ folder, value, onChange, active, disabled, message: shared, scope, imageSupport, modelName, previewToken, onChooseModel }: {
  folder: string | null;
  value: Attachments;
  onChange: (next: Attachments) => void;
  active: boolean;
  disabled: boolean;
  message?: { current: number };
  scope?: string;
  /** Unknown is not a refusal; only explicit false blocks sending a picture. */
  imageSupport?: boolean;
  modelName?: string;
  previewToken?: string;
  onChooseModel?: () => void;
}) {
  const available = hasNativePicker();
  const usable = folder !== null && folder !== "";
  const files = usable && value.folder === folder ? value.files : NO_FILES;
  const elsewhere = value.files.length > 0 && value.folder !== null && value.folder !== folder ? { folder: value.folder, count: value.files.length } : null;
  const [refused, setRefused] = useState<Refused | null>(null);
  const [dragging, setDragging] = useState(false);
  const [added, setAdded] = useState(0);
  type Outside = { folder: string; scope: string; count: number; items: PendingTextFile[]; order: readonly AttachedFile[] };
  const [outside, setOutside] = useState<Outside | null>(null);
  const [confirmingOutside, setConfirmingOutside] = useState<Outside | null>(null);
  const pending = useRef<Outside | null>(null);
  const now = useRef({ folder, files, value, active, disabled, scope, onChange });
  now.current = { folder, files, value, active, disabled, scope, onChange };
  const mounted = useRef(false);
  const asking = useRef<symbol | null>(null);
  const own = useRef(0);
  const message = shared ?? own;
  const release = (atScope: string, items: readonly PendingTextFile[]) => {
    for (const { id } of items) void attachFiles(atScope, { op: "discard", id });
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pending.current) release(pending.current.scope, pending.current.items);
      pending.current = null;
    };
  }, []);
  function closeOutside() {
    const batch = pending.current;
    pending.current = null;
    setOutside(null);
    return batch;
  }
  const discardOutside = () => {
    const batch = closeOutside();
    if (batch) release(batch.scope, batch.items);
  };
  useEffect(() => {
    const batch = pending.current;
    if (batch && (!active || disabled || batch.scope !== scope || batch.folder !== folder)) {
      pending.current = null;
      setOutside(null);
      release(batch.scope, batch.items);
    }
  }, [active, disabled, scope, folder]);

  const forget = () => {
    message.current += 1;
    asking.current = null;
    discardOutside();
    setRefused(null);
    setAdded(0);
  };

  function removeStaged(atScope: string, entries: readonly AttachedFile[]) {
    for (const file of entries) if (file.id !== undefined && !file.gone) void attachFiles(atScope, { op: "remove", id: file.id });
  }
  function changeFiles(at: string, next: readonly AttachedFile[]) {
    const previous = now.current.value;
    if (previous.folder !== null && previous.folder !== at && previous.scope) removeStaged(previous.scope, previous.files);
    now.current.files = next;
    now.current.value = { folder: at, files: next, scope: now.current.scope };
    now.current.onChange(now.current.value);
  }
  function append(at: string, atScope: string, incoming: readonly AttachedFile[], order: readonly AttachedFile[] = []) {
    const held = [...now.current.files];
    const overflow: AttachedFile[] = [];
    let added = 0;
    for (const file of incoming) {
      if (held.some((other) => file.id === undefined
        ? other.id === undefined && file.name === other.name : file.id === other.id)) continue;
      const replace = file.id !== undefined ? held.findIndex((other) => other.gone && other.name === file.name) : -1;
      if (replace >= 0) held[replace] = file;
      else if (held.length < MAX_FILES) held.push(file);
      else {
        overflow.push(file);
        continue;
      }
      added++;
    }
    removeStaged(atScope, overflow);
    if (added > 0) {
      // Only rearrange the slots occupied by this paste. Keep earlier chips and any restored slots in place.
      const staged = order.filter((file) => held.includes(file));
      let index = 0;
      changeFiles(at, staged.length > 0 ? held.map((file) => staged.includes(file) ? staged[index++]! : file) : held);
    }
    return { added, over: overflow.length };
  }
  const canAdd = () => available && !!now.current.folder && !!now.current.scope && !now.current.disabled && now.current.active
    && asking.current === null && pending.current === null;
  const add = async (source: AttachSource | readonly File[]) => {
    const { folder: at, scope: atScope } = now.current;
    if (!at || !atScope || !canAdd()) return;
    const request = Symbol();
    const forMessage = message.current;
    asking.current = request;
    setRefused(null);
    setAdded(0);
    const current = () => mounted.current && message.current === forMessage && now.current.folder === at && now.current.scope === atScope;
    const atFolder = atScope.startsWith("draft:") ? { folder: at } : {};
    const refusals = nothing(at);
    const refuse = (key: Refusal, count: number) => {
      if (count > 0) refusals.reasons[key] = (refusals.reasons[key] ?? 0) + count;
    };
    const accepted: AttachedFile[] = [];
    const pendingItems: PendingTextFile[] = [];
    const order: AttachedFile[] = [];
    let remainingBytes = MAX_PASTE_BATCH_BYTES;
    const sources = typeof source === "string" ? [source] : source.slice(0, MAX_FILES);
    if (typeof source !== "string") refusals.over = source.length - sources.length;
    try {
      for (const entry of sources) {
        if (!current()) return;
        let action: AttachRequest;
        if (typeof entry === "string") {
          action = { op: entry, ...atFolder };
        } else {
          if (entry.size === 0 || entry.size > MAX_PASTE_BYTES || entry.size > remainingBytes) {
            refuse(entry.size === 0 ? "unsupported" : entry.size > MAX_PASTE_BYTES ? "too_large" : "total_bytes", 1);
            continue;
          }
          let bytes: ArrayBuffer;
          try {
            bytes = await entry.arrayBuffer();
          } catch {
            refuse("unreadable", 1);
            continue;
          }
          if (!current()) return;
          action = { op: "paste", bytes, name: entry.name, ...atFolder };
        }
        const result = await attachFiles(atScope, action);
        if (result.kind === "cancelled") continue;
        if (result.kind !== "found") {
          // Expiry belongs to confirm/discard, never to add.
          refusals.problem ??= result.kind === "folder" ? result.code : result.kind === "wait" ? "wait" : "failed";
          continue;
        }
        accepted.push(...result.files);
        pendingItems.push(...result.pending);
        if (action.op === "paste") order.push(...result.files, ...result.pending);
        if (action.op === "paste" && (result.files.length > 0 || result.pending.length > 0)) remainingBytes -= action.bytes.byteLength;
        const detailed = REFUSALS.some((key) => key !== "too_many_pictures" && result.reasons?.[key]);
        if (!detailed) {
          refusals.pictures += result.pictures;
          refusals.outside += result.outside;
          refusals.unusable += result.unusable;
        }
        refusals.over += result.over;
        for (const key of REFUSALS) refuse(key, result.reasons?.[key] ?? 0);
      }
      if (!current()) return;
      const taken = append(at, atScope, accepted);
      accepted.length = 0;
      setAdded(taken.added);
      let slots = Math.max(0, MAX_FILES - now.current.files.length);
      const replaceable = now.current.files.filter((file) => file.gone).map((file) => file.name);
      const items = pendingItems.filter((file) => {
        const replacing = replaceable.indexOf(file.name);
        if (replacing >= 0) {
          replaceable.splice(replacing, 1);
          return true;
        }
        if (slots === 0) return false;
        slots--;
        return true;
      });
      refusals.over += taken.over + pendingItems.length - items.length;
      if (hasRefusals(refusals)) setRefused(refusals);
      if (items.length > 0 && now.current.active && !now.current.disabled) {
        release(atScope, pendingItems.filter((file) => !items.includes(file)));
        const batch = { folder: at, scope: atScope, items, count: items.length, order };
        pending.current = batch;
        pendingItems.length = 0;
        setOutside(batch);
      }
    } catch {
      if (current()) setRefused({ ...refusals, problem: "failed" });
    } finally {
      // Until handed off to the draft or consent dialog, this request owns all staged IDs.
      removeStaged(atScope, accepted);
      release(atScope, pendingItems);
      if (asking.current === request) asking.current = null;
    }
  };

  const confirmOutside = async () => {
    const batch = closeOutside();
    if (!batch) return;
    const { scope: atScope, folder: at, items } = batch;
    setConfirmingOutside(batch);
    const request = Symbol();
    const forMessage = message.current;
    asking.current = request;
    const accepted: AttachedFile[] = [];
    const confirmed = new Map<string, AttachedFile[]>();
    let failed = 0;
    let expired = false;
    let noRoom = 0;
    try {
      for (const { id } of items) {
        const result = await attachFiles(atScope, { op: "confirm", id });
        if (result.kind === "found" && result.files.length > 0) {
          accepted.push(...result.files);
          confirmed.set(id, result.files);
        } else if (result.kind === "found" && result.reasons?.no_room) noRoom += result.reasons.no_room;
        else if (result.kind === "pending_expired") expired = true;
        else failed++;
      }
      if (!mounted.current || message.current !== forMessage || now.current.scope !== atScope || now.current.folder !== at) {
        removeStaged(atScope, accepted);
        return;
      }
      const order = batch.order.flatMap((file) => file.id?.startsWith("pending-") ? confirmed.get(file.id) ?? [] : [file]);
      const taken = append(at, atScope, accepted, order);
      setAdded(taken.added);
      if (failed || expired || noRoom || taken.over) setRefused((previous) => {
        const old = previous?.folder === at ? previous : nothing(at);
        return { ...old, expired: old.expired || expired, problem: failed ? "failed" : old.problem, over: old.over + taken.over,
          reasons: noRoom ? { ...old.reasons, no_room: (old.reasons.no_room ?? 0) + noRoom } : old.reasons };
      });
    } finally {
      setConfirmingOutside((held) => held === batch ? null : held);
      if (asking.current === request) asking.current = null;
    }
  };

  const addNow = useRef(add);
  addNow.current = add;
  const listening = available && active && usable && !!scope && !disabled;
  useEffect(() => {
    if (!listening) return;
    const stop = onFileDrag((what) => {
      const covered = otherModalOpen() || document.querySelector("[data-palette]") !== null;
      setDragging(what === "enter" && !covered);
      if (what === "drop" && !covered) void addNow.current("drop");
    });
    return () => { stop(); setDragging(false); };
  }, [listening]);

  const imageBlocked = imageSupport === false && files.some((file) => isImageAttachment(file) && !file.gone);
  const goneBlocked = files.some((file) => file.gone);
  const clear = () => {
    forget();
    const atScope = value.scope ?? (value.folder === folder ? scope : undefined);
    if (atScope) removeStaged(atScope, value.files);
    onChange(NO_ATTACHMENTS);
  };
  const visibleOutside = outside && active && !disabled && outside.scope === scope && outside.folder === folder ? outside : null;
  const outsideBlocked = visibleOutside !== null || (confirmingOutside !== null && confirmingOutside.scope === scope && confirmingOutside.folder === folder);
  return {
    available, scope, imageBlocked, goneBlocked, outsideBlocked, blocked: imageBlocked || goneBlocked || outsideBlocked,
    modelName, previewToken, onChooseModel, folder, files,
    elsewhere: available ? elsewhere : null,
    removeElsewhere: clear,
    disabled: disabled || !scope,
    dragging, added,
    outside: visibleOutside,
    confirmOutside, discardOutside,
    refused: refused !== null && refused.folder === folder ? refused : null,
    add: () => void add("dialog"),
    paste: (event: ClipboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || !canAdd() || otherModalOpen() || document.querySelector("[data-palette]") !== null) return;
      const files = clipboardFiles(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void add(files);
    },
    remove: (file: AttachedFile) => {
      setAdded(0);
      if (scope) removeStaged(scope, [file]);
      if (folder !== null) changeFiles(folder, now.current.files.filter((item) => item !== file));
    },
    /** A sent message may still be queued or awaiting a refusal; do not remove its files. */
    forget,
    clear,
    dismiss: (key: NoticeKey) => setRefused((held) => (held === null ? null : without(held, key))),
  };
}

/** For a composer whose chip row is drawn by its parent (the task chat's `bar`). */
export const AttachContext = createContext<Attach | null>(null);

/** "Add files", in the composer's chip row. Not drawn without the desktop's file dialog. */
export function AttachButton({ attach }: { attach: Attach }) {
  const { t } = useTranslation();
  if (!attach.available) return null;
  const reason = attach.outsideBlocked ? t("attach.outside_answer_first") : attach.folder === null || attach.folder === "" ? t("home.reason.no_folder") : attach.disabled ? t("attach.unavailable") : null;
  return (
    <TipButton data-attach label={t(attach.scope ? "attach.image_hint" : "attach.hint")} side="above-start" reason={reason} onActivate={attach.add}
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
function AddedFile({ file, onRemove, previewToken, large = false }: { file: AttachedFile; onRemove?: () => void; previewToken?: string; large?: boolean }) {
  const { t, i18n } = useTranslation();
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const image = isImageAttachment(file);
  const previewId = image && file.preview === true && !file.gone ? file.id : undefined;
  const [previewResult, setPreviewResult] = useState<{ id: string; src: string | null }>();
  const [decoded, setDecoded] = useState(false);
  useEffect(() => {
    if (!previewId || !previewToken) return;
    const request = new AbortController();
    void picturePreview(previewId, previewToken, request.signal).then((src) => {
      if (!request.signal.aborted) setPreviewResult({ id: previewId, src });
    });
    return () => request.abort();
  }, [previewId, previewToken]);
  const label = plainText(t("attach.preview_open", { name: file.name }));
  const src = previewToken && previewResult?.id === previewId ? previewResult?.src : undefined;
  const failed = () => { if (previewId) setPreviewResult({ id: previewId, src: null }); };
  const preview = previewId && previewToken
    ? { onPreview: setOpener, previewLabel: label, thumbnail: src ?? undefined, onThumbnailError: failed }
    : {};
  const remove: { onRemove: () => void; removeLabel: string } | { onRemove?: undefined; removeLabel?: never } = onRemove
    ? { onRemove, removeLabel: plainText(t("attach.remove", { name: file.name })) } : {};
  const { width, height, size } = file;
  const detail = image && width !== undefined && height !== undefined ? `${width}×${height}`
    : size === undefined ? undefined : new Intl.NumberFormat(i18n.language, { style: "unit", unit: size < 1000 ? "byte" : "kilobyte", maximumFractionDigits: 1 }).format(size < 1000 ? size : size / 1000);
  return <>
    {large && previewId && previewToken && src !== null && width !== undefined && height !== undefined ? (
      <SentPictureTile width={width} height={height} src={src} label={label} name={file.name}
        loading={!decoded && <span className="px-2 text-xs text-muted" role="status">{t("attach.preview_loading")}</span>}
        onLoad={() => setDecoded(true)} onError={failed} onPreview={setOpener} />
    ) : (
      <FileChip name={file.name} picture={image} detail={detail} tag={file.nameOnly ? t("attach.name_only") : undefined} gone={file.gone ? t("attach.gone") : undefined}
        {...preview}
        {...remove} />
    )}
    {opener && previewId && previewToken && <PreviewDialog key={previewId} id={previewId} token={previewToken} file={file} label={label} opener={opener} onClose={() => setOpener(null)} />}
  </>;
}

function PreviewDialog({ id, token, file, label, opener, onClose }: {
  id: string; token: string; file: AttachedFile; label: string; opener: HTMLElement; onClose: () => void;
}) {
  const { t } = useTranslation();
  const [src, setSrc] = useState<string | null>();
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void picturePreview(id, token, request.signal).then((url) => { if (!request.signal.aborted) setSrc(url); });
    return () => request.abort();
  }, [id, token]);
  return <Dialog label={label} opener={opener} onClose={onClose} width="wide">
    <div className="space-y-3 p-4">
      <h2 className="m-0 [overflow-wrap:anywhere] text-sm font-semibold"><bdi>{file.name}</bdi></h2>
      <div data-picture-stage className="relative grid h-[min(56vh,36rem)] place-items-center overflow-hidden rounded-md bg-bg">
        {src && <img src={src} alt={file.name} className="absolute inset-0 size-full object-contain" onLoad={() => setLoaded(true)} onError={() => setSrc(null)} />}
        {!loaded && src !== null && <p role="status" className="m-0 px-4 text-center text-sm text-muted">{t("attach.preview_loading")}</p>}
        {src === null && <p role="status" className="m-0 px-4 text-center text-sm text-muted">{t("attach.preview_unavailable")}</p>}
      </div>
      {file.width !== undefined && file.height !== undefined && <p className="m-0 text-xs text-muted">{t("attach.preview_dimensions", { width: file.width, height: file.height })}</p>}
      <div className="flex justify-end"><Button type="button" variant="secondary" size="sm" onClick={onClose}>{t("attach.preview_close")}</Button></div>
    </div>
  </Dialog>;
}

// Interpolate translated text around a marker, then render the untrusted value only as an isolated text node.
const DATA_MARK = "\uFFF0";
function isolatedText(template: string, value: string) {
  const [before, after] = template.split(DATA_MARK);
  return <>{before}<bdi>{value}</bdi>{after}</>;
}

function OutsideTextFiles({ attach }: { attach: Attach }) {
  const { t } = useTranslation();
  const title = useId();
  const description = useId();
  const card = useRef<HTMLElement>(null);
  const batch = attach.outside;
  const one = batch?.count === 1;
  const name = one ? batch.items[0]!.name : "";
  const question = one ? t("attach.outside_confirm_title_single", { name: DATA_MARK })
    : t("attach.outside_confirm_title_multiple", { count: batch?.count });
  const body = t(one ? "attach.outside_confirm_body_one" : "attach.outside_confirm_body_other", { count: batch?.count });
  const answer = (add: boolean) => {
    const input = card.current?.closest("[data-composer]")?.querySelector<HTMLTextAreaElement>("textarea");
    if (add) void attach.confirmOutside();
    else attach.discardOutside();
    input?.focus();
  };
  return <>
    <p role="status" data-outside-announcement className="sr-only">
      {batch && <>{one ? isolatedText(question, name) : question}{" "}{body}</>}
    </p>
    {batch && <Card ref={card} as="section" pad="sm" size="13" aria-labelledby={title} aria-describedby={description} data-outside-attachment
      className="space-y-2" onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        answer(false);
      }}>
      <h2 id={title} className="m-0 font-semibold [overflow-wrap:anywhere]">{one ? isolatedText(question, name) : question}</h2>
      <p id={description} className="m-0 text-text2">{body}</p>
      {!one && <ul aria-label={t("attach.list")} className="m-0 flex max-h-28 list-none flex-wrap gap-1.5 overflow-y-auto p-0">
        {batch.items.map((file) => <AddedFile key={file.id} file={file} />)}
      </ul>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={() => answer(false)}>{t("attach.outside_confirm_cancel")}</Button>
        <Button type="button" variant="primary" size="sm" onClick={() => answer(true)}>{t(one ? "attach.outside_confirm_attach_single" : "attach.outside_confirm_attach_multiple")}</Button>
      </div>
    </Card>}
  </>;
}

/** The files at the top of the message box, with what will happen to them. */
export function FileChips({ attach, compact = false }: { attach: Attach; /** An approval is waiting: only the number of files stays. */ compact?: boolean }) {
  const { t } = useTranslation();
  const list = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const lineId = useId();
  // Removing a chip would drop focus to the page: it goes to the next one, or back to "Add files".
  const remove = (file: AttachedFile, index: number) => {
    const box = list.current?.closest("[data-composer]");
    attach.remove(file);
    requestAnimationFrame(() => {
      const left = box?.querySelectorAll<HTMLElement>("[data-file-remove]") ?? [];
      (left[Math.min(index, left.length - 1)] ?? box?.querySelector<HTMLElement>("[data-attach]"))?.focus();
    });
  };
  const { elsewhere } = attach;
  const hasFileNote = !compact && attach.files.some((file) => file.id === undefined);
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
      <OutsideTextFiles attach={attach} />
      {attach.available && attach.files.length > 0 && (
        <div ref={list} data-attached className="flex flex-col gap-1 px-1 pb-0.5">
          <ul aria-label={t("attach.list")} className={`m-0 ${compact ? "hidden" : "flex"} max-h-[4.75rem] list-none flex-wrap items-center gap-1.5 overflow-y-auto p-0`}>
            {attach.files.map((file, index) => <AddedFile key={file.id ?? `name:${file.name}`} file={file} previewToken={attach.previewToken} onRemove={() => remove(file, index)} />)}
          </ul>
          {/* Keep the count visible when the chip list is compact, and available to screen readers even without a note. */}
          <p className={compact || hasFileNote ? "m-0 text-xs text-muted" : "sr-only"}><span data-file-count className="font-semibold">{t("attach.count", { count: attach.files.length })}</span>{hasFileNote ? <> · {t("attach.note")}</> : !compact && attach.files.some(isImageAttachment) && <> · {t("attach.image_note")}</>}</p>
          {!compact && attach.files.some((file) => file.nameOnly) && <p className="m-0 text-xs text-warn">{t("attach.name_only_long")}</p>}
        </div>
      )}
    </>
  );
}

/** The files a message carried (or carries, on a "not sent" card: give its own `label`), above its text. */
export function SentFiles({ files, label, previewToken }: { files: readonly AttachedFile[]; label?: string; previewToken?: string }) {
  const { t } = useTranslation();
  return (
    <ul aria-label={label ?? t("attach.sent_list")} data-sent-files className="m-0 mb-2 flex list-none flex-wrap gap-1.5 whitespace-normal p-0">
      {files.map((file, index) => <AddedFile key={file.id ?? `${index}:${file.name}`} file={file} previewToken={previewToken} large />)}
    </ul>
  );
}

export function AttachmentModelWarning({ attach }: { attach: Pick<Attach, "imageBlocked" | "modelName" | "onChooseModel"> }) {
  const { t } = useTranslation();
  if (!attach.imageBlocked) return null;
  return <Notice tone="warn" role="status" aria-label={t("attach.image_unsupported")} data-attachment-model-warning
    action={attach.onChooseModel && <Button variant="secondary" size="sm" onClick={attach.onChooseModel}>{t("attach.image_choose_model")}</Button>}>
    <p className="m-0">{attach.modelName ? isolatedText(t("attach.image_model_warning", { model: DATA_MARK }), modelLabel(attach.modelName))
      : <>{t("attach.image_unsupported")}. {t("attach.image_unsupported_body")}</>}</p>
  </Notice>;
}

/** What was not added, and why, above the message box. */
export function AttachNotices({ attach, showModelWarning = true }: { attach: Attach; showModelWarning?: boolean }) {
  const { t } = useTranslation();
  const region = useRef<HTMLDivElement>(null);
  const { refused, folder } = attach;
  const name = folder === null ? "" : spoofable(folder) ? t("attach.this_folder") : basename(folder);
  const notices = refused === null ? [] : [
    refused.expired && { key: "expired" as const, title: t("attach.outside_expired"), body: null },
    refused.problem !== null && { key: refused.problem, title: t(refused.problem === "wait" ? "newtask.picker_wait" : refused.problem === "failed" ? "attach.failed" : createErrorKey(refused.problem)!), body: null },
    ...REFUSALS.filter((key) => refused.reasons[key]).map((key) => ({ key, title: t(`attach.refusal_${key}`, { count: refused.reasons[key] }), body: null })),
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
    <>
      {attach.goneBlocked && <Notice tone="warn" role="status">{t("attach.gone_body")}</Notice>}
      {showModelWarning && <AttachmentModelWarning attach={attach} />}
      {/* Always mounted: a region that appears already filled is often not announced. */}
      <div ref={region} role="status" data-attach-notices className={notices.length === 0 ? "sr-only" : "flex max-h-36 min-h-14 flex-col gap-2 overflow-y-auto [@media(max-height:700px)]:max-h-28"}>
        {notices.map(({ key, title, body }, index) => (
          <Notice key={key} tone="warn" data-attach-notice={key} title={title}
            action={<IconButton data-attach-dismiss aria-label={t("attach.dismiss")} onClick={(event) => dismiss(key, index, event.currentTarget)}><Icon name="x" size={14} /></IconButton>}>
            {body !== null && <p className="m-0 text-text2">{body}</p>}
          </Notice>
        ))}
      </div>
    </>
  );
}

/** Shown while files are dragged over the window, over the area whose composer would take them. */
export function DropOverlay({ attach }: { attach: Attach }) {
  const { t } = useTranslation();
  if (!attach.dragging || attach.folder === null) return null;
  const folder = spoofable(attach.folder) ? t("attach.this_folder") : basename(attach.folder);
  return <DropSurface data-drop className="absolute inset-2 z-40" title={t("attach.drop_title")} hint={t(attach.scope ? "attach.image_drop_sub" : "attach.drop_sub", { folder, max: MAX_FILES })} />;
}
