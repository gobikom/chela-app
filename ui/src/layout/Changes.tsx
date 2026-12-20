import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "../ui/icons";
import { TipButton } from "../ui/Tooltip";
import { useHeadingFocus, useSection } from "./AppShell";
import { byFolder, groupTotal, splitPath, totalOf, visible, type ChangesGroup, type PreviewPart } from "./changes-data";
import { StatusIcon, useStateLabel, useTabTitle } from "./TaskStatus";
import { SHOW_PATHS } from "./Workspace";
import { Select } from "../ui/Select";

type View = "files" | "folders";
const ALL = "all";

/** What the screen can't do yet, said once per group: the sentence is the control's reason (and its accessible description). */
function UndoAll() {
  const { t } = useTranslation();
  return (
    <TipButton label={t("changes.undo_all")} reason={t("changes.undo_needs_update")} side="below-end"
      className="inline-flex min-h-[34px] cursor-not-allowed items-center justify-center gap-2 whitespace-nowrap rounded-[10px] border border-dashed border-line-subtle bg-transparent px-3.5 text-13.5 font-medium text-dim opacity-70">
      <Icon name="undo" size={14} />
      {t("changes.undo_all")}
    </TipButton>
  );
}

/**
 * A path as text, left to right inside any language (a Thai sentence must not reorder it). `white-space: pre` keeps
 * single inner spaces (the bridge never sends a name with edge, only or doubled spaces); the full text is in
 * the title, and the bdi itself truncates inside its column (its box is clipped, so it never overlaps its neighbours).
 */
function Path({ text, className = "" }: { text: string; className?: string }) {
  return <span className={`block min-w-0 max-w-full ${className}`} title={text}><bdi dir="ltr" className="block overflow-hidden text-ellipsis whitespace-pre">{text}</bdi></span>;
}

/** The lines for what a list cannot show: more / unlisted / outside / unshown, or Read only. Fixed keys only. */
function FixedLines({ group, showPaths }: { group: ChangesGroup; showPaths: boolean }) {
  const { t } = useTranslation();
  const { changes } = group;
  if (group.readOnly) return <p className="px-2.5 text-sm text-muted">{t("workspace.changes.read_only")}</p>;
  if (!changes) return null;
  const unshown = changes.unshown;
  const nothing = groupTotal(changes) === 0 && !changes.outside && !unshown && !changes.unlisted;
  return (
    <div className="space-y-1 px-2.5 text-sm text-muted">
      {nothing && <p>{t("workspace.changes.empty")}</p>}
      {showPaths && changes.more > 0 && <p>{t("workspace.changes.more", { count: changes.more })}</p>}
      {changes.unlisted && <p>{t("workspace.changes.unlisted")}</p>}
      {changes.outside > 0 && <p>{t("workspace.changes.outside", { count: changes.outside })}</p>}
      {unshown > 0 && <p>{t("workspace.changes.unshown", { count: unshown })}</p>}
    </div>
  );
}

function FileRow({ path, selected, onOpen }: { path: string; selected: boolean; onOpen: () => void }) {
  const { t } = useTranslation();
  const { dir, name } = splitPath(path);
  // A native button: focusable, and Enter and Space activate it. The selected row is marked for assistive tech and by its fill.
  return (
    <li>
      <button type="button" aria-current={selected ? "true" : undefined} onClick={onOpen}
        className={`grid min-h-[52px] w-full grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-3 rounded-[10px] px-2.5 py-1.5 text-start hover:bg-card ${selected ? "bg-ctl-h shadow-[inset_0_0_0_1px_hsl(var(--ring))]" : ""}`}>
        <span aria-hidden="true" className="grid h-8 w-8 place-items-center rounded-[7px] bg-ctl-h text-text2"><Icon name="doc" size={16} /></span>
        <span className="flex min-w-0 flex-col">
          <Path text={name} className="font-[550]" />
          {dir ? <Path text={dir} className="font-mono text-xs text-muted" /> : <span className="min-w-0 text-xs text-muted [overflow-wrap:anywhere]">{t("changes.folder_root")}</span>}
        </span>
        <span className="shrink-0 whitespace-nowrap rounded-full bg-accent/[.12] px-2.5 py-0.5 text-xs font-semibold text-accent-t">{t("changes.changed")}</span>
      </button>
    </li>
  );
}

function FolderCards({ files, labelledBy }: { files: string[]; labelledBy: string }) {
  const { t } = useTranslation();
  return (
    <ul role="list" aria-labelledby={labelledBy} className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2.5 px-2.5">
      {byFolder(files).map(({ dir, count }) => (
        <li key={dir} className="flex min-w-0 flex-col gap-1 rounded-xl border border-card-line bg-card p-2.5">
          <span className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="text-accent-t"><Icon name="folder" size={15} /></span>
            {dir ? <Path text={dir} className="min-w-0 flex-1 text-12.5 font-semibold" /> : <span className="min-w-0 flex-1 truncate text-12.5 font-semibold">{t("changes.folder_root")}</span>}
          </span>
          <span className="text-xs text-muted">{t("changes.group_count", { count })}</span>
        </li>
      ))}
    </ul>
  );
}

function Group({ group, view, showPaths, picked, onOpen }: {
  group: ChangesGroup; view: View; showPaths: boolean; picked: string | null; onOpen: (group: ChangesGroup, path: string) => void;
}) {
  const { t } = useTranslation();
  const tabTitle = useTabTitle();
  const stateLabel = useStateLabel();
  const headingId = useId();
  const total = groupTotal(group.changes);
  const files = group.changes?.files ?? [];
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-1.5 pb-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2.5 px-2.5 pb-1.5 pt-3.5">
        <StatusIcon state={group.state} />
        <h2 id={headingId} title={tabTitle(group.number, group.folder, group.name, true, group.bot ?? null)} className="m-0 min-w-0 max-w-full truncate text-sm font-semibold">
          {tabTitle(group.number, group.folder, group.name, true, group.bot ?? null)}
          <span className="sr-only">{`, ${stateLabel(group.state)}`}</span>
        </h2>
        <span className="text-13 text-muted">{group.readOnly ? t("safety.read_only") : t("changes.group_count", { count: total })}</span>
        <span className="flex-1" />
        {total > 0 && <UndoAll />}
      </div>
      {showPaths && files.length > 0 && !group.readOnly && (
        view === "files"
          ? <ul role="list" aria-labelledby={headingId}>{files.map((file) => <FileRow key={file} path={file} selected={file === picked} onOpen={() => onOpen(group, file)} />)}</ul>
          : <FolderCards files={files} labelledBy={headingId} />
      )}
      <FixedLines group={group} showPaths={showPaths} />
    </section>
  );
}

/**
 * The preview of the picked file, as plain text only: the file's text is untrusted, so it is only ever a text child of a
 * `<pre>` (never markup, never a link), with hidden and bidi characters drawn as visible `⟨U+XXXX⟩` stand-ins. Every
 * reason line comes from a fixed key, and the name and the text are never logged.
 */
function Preview({ path, state }: { path: string | null; state: ChangesGroup["preview"] }) {
  const { t } = useTranslation();
  const nameId = useId();
  const text = path !== null && state?.path === path && state.status === "text" ? state.text : null;
  // Mapping up to 64 KiB is done once per text, not on every render.
  const parts: PreviewPart[] = useMemo(() => (text === null ? [] : visible(text)), [text]);
  const name = path === null ? "" : splitPath(path).name;
  const shown = state?.path === path ? state : null;
  const status = path === null ? ""
    : shown === null || shown.status === "loading" ? t("changes.preview.loading")
      : shown.status === "refused" ? t(`changes.preview.${shown.code}`)
        : parts.length === 0 ? t("changes.preview.empty") : "";
  return (
    <div className={path === null ? "contents" : "flex min-h-0 flex-1 flex-col"}>
      {path !== null && <div className="border-b border-line px-4 py-3"><Path text={name} className="text-sm font-semibold" /></div>}
      <div className={path === null ? "contents" : "min-h-0 flex-1 overflow-auto px-4 py-3"}>
        {path === null && <p className="m-6 rounded-xl border border-dashed border-line-subtle p-[22px] text-center text-13 text-muted">{t("changes.preview.pick")}</p>}
        <p role="status" className={!status ? "sr-only" : `m-0 text-13 ${shown?.status === "refused" ? "text-text2" : "text-muted"}`}>{status}</p>
        {shown?.status === "text" && parts.length > 0 && (
          <div role="region" aria-labelledby={nameId} tabIndex={0} className="focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
            <span id={nameId} className="sr-only">{name}</span>
            <pre dir="ltr" className="m-0 whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">
              {parts.map((part, index) => part.marker
                ? <span key={index} className="rounded-sm bg-warn/[.12] px-0.5 text-warn">{part.text}</span>
                : part.text)}
            </pre>
          </div>
        )}
      </div>
      {shown?.status === "text" && <p className="m-0 border-t border-line px-4 py-2 text-xs text-muted">{t("changes.preview.note")}</p>}
    </div>
  );
}

/**
 * Changes (v6 P0-6, honest data). Per open task: what chela's own file tools changed, from each task's latest
 * `changed_files`. The bridge sends names (and no action, size or diff), so a row says only "Changed"; Undo is said to
 * need a chela update. Picking a row asks the bridge for that file's text (#214). Names appear only when `showPaths` is on, as text in `<bdi dir="ltr">`.
 */
export function Changes({ showPaths = SHOW_PATHS }: { showPaths?: boolean } = {}) {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const { changeGroups } = useSection();
  const tabTitle = useTabTitle();
  const [view, setView] = useState<View>("files");
  const [pick, setPick] = useState(ALL);
  // The file picked for preview: which task and which listed name.
  const [file, setFile] = useState<{ id: string; path: string } | null>(null);
  const filterId = useId();
  const segs = useRef<(HTMLButtonElement | null)[]>([]);
  // A task that closed since it was picked falls back to all tasks.
  const task = changeGroups.some((group) => group.id === pick) ? pick : ALL;
  const shown = task === ALL ? changeGroups : changeGroups.filter((group) => group.id === task);
  const total = totalOf(changeGroups);
  // A pick lasts only while its row is on screen: the task is still open and shown, the Files view is on and the name is still listed.
  const owner = file === null ? undefined : shown.find((group) => group.id === file.id);
  const picked = owner && view === "files" && !owner.readOnly && owner.changes?.files.includes(file?.path ?? "") ? file : null;
  useEffect(() => { if (file !== null && picked === null) setFile(null); }, [file, picked]);
  const openFile = (group: ChangesGroup, path: string) => {
    setFile({ id: group.id, path });
    // The same file again asks again ("as it is now"), except while its answer is still on the way.
    if (!(group.preview?.path === path && group.preview.status === "loading")) group.openPreview(path);
  };
  // "No files changed yet" only when nothing is known to have changed or may have: outside, unshown or unlisted changes still count.
  const somethingElse = changeGroups.some((group) => group.changes && (group.changes.outside > 0 || group.changes.unshown > 0 || group.changes.unlisted));
  const views: readonly { id: View; label: string }[] = [
    { id: "files", label: t("changes.view_files") },
    { id: "folders", label: t("changes.view_folders") },
  ];
  // Arrow keys / Home / End move between the two views and switch to the one reached (Tab still reaches each button).
  const onSegKey = (event: KeyboardEvent, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = views.length - 1;
    const next = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last }[event.key];
    const target = next === undefined ? undefined : views[next];
    if (next === undefined || !target) return;
    event.preventDefault();
    setView(target.id);
    segs.current[next]?.focus();
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex flex-col gap-2.5 border-b border-line px-6 pb-3 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-0 flex-1 flex-col">
              <h1 ref={heading} tabIndex={-1} className="h1 outline-none">{t("changes.title")}</h1>
              <span className="text-13 text-muted max-[1100px]:hidden">{t("changes.intro")}</span>
            </div>
            <div role="group" aria-label={t("changes.view")} className="inline-flex flex-wrap gap-0.5 rounded-md bg-seg p-0.5">
              {views.map(({ id, label }, index) => (
                <button key={id} ref={(el) => { segs.current[index] = el; }} type="button" aria-pressed={view === id} onClick={() => setView(id)}
                  onKeyDown={(event) => onSegKey(event, index)}
                  className={`seg-option min-h-[32px] whitespace-nowrap rounded-md border border-transparent px-3 text-12.5 font-medium ${view === id ? "bg-seg-pill font-semibold text-seg-pill-fg shadow-pill-edge" : "text-muted hover:text-fg"}`}>
                  <span className="page-tab-label block" data-label={label}>{label}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <label htmlFor={filterId} className="sr-only">{t("changes.task_filter")}</label>
            <Select id={filterId} value={task} onChange={(event) => setPick(event.target.value)} wrapperClassName="w-[260px] min-w-[190px]">
              <option value={ALL}>{t("changes.all_tasks")}</option>
              {changeGroups.map((group) => <option key={group.id} value={group.id}>{tabTitle(group.number, group.folder, group.name, true, group.bot ?? null)}</option>)}
            </Select>
            <p role="status" className="m-0 min-w-0 text-13 text-muted">{total > 0 || somethingElse ? t("changes.total", { count: total }) : t("changes.none")}</p>
          </div>
        </div>
        <div role="region" aria-label={t("changes.list_label")} tabIndex={0}
          className="min-h-0 flex-1 overflow-auto px-4 pb-[60px] pt-3 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2">
          {shown.length === 0
            ? <p className="m-3 rounded-xl border border-dashed border-line-subtle p-[22px] text-center text-muted">{t("changes.no_tasks")}</p>
            : shown.map((group) => <Group key={group.id} group={group} view={view} showPaths={showPaths} onOpen={openFile} picked={picked?.id === group.id ? picked.path : null} />)}
          <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-card-line bg-card px-3.5 py-2.5 text-13 text-text2">
            <span aria-hidden="true" className="mt-0.5 text-muted"><Icon name="info" /></span>
            <span>{t("changes.note")}</span>
          </div>
        </div>
      </div>
      <aside aria-label={t("changes.preview_label")}
        className="flex w-[360px] min-w-[280px] shrink flex-col border-s border-line bg-panel max-[1100px]:w-[300px]">
        <Preview path={picked?.path ?? null} state={owner?.preview ?? null} />
      </aside>
    </div>
  );
}
