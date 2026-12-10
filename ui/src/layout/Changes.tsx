import { useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "../ui/icons";
import { TipButton } from "../ui/Tooltip";
import { useHeadingFocus, useSection } from "./AppShell";
import { byFolder, groupTotal, listable, splitPath, totalOf, type ChangesGroup } from "./changes-data";
import { StatusIcon, useStateLabel, useTabTitle } from "./TaskStatus";
import { SHOW_PATHS } from "./Workspace";

type View = "files" | "folders";
const ALL = "all";

/** What the screen can't do yet, said once per group: the sentence is the control's reason (and its accessible description). */
function UndoAll() {
  const { t } = useTranslation();
  return (
    <TipButton label={t("changes.undo_all")} reason={t("changes.undo_needs_update")} side="below-end"
      className="inline-flex min-h-[34px] cursor-not-allowed items-center justify-center gap-2 whitespace-nowrap rounded-[10px] border border-dashed border-line2 bg-transparent px-3.5 text-[13.5px] font-medium text-dim opacity-70">
      <Icon name="undo" size={14} />
      {t("changes.undo_all")}
    </TipButton>
  );
}

/**
 * A path as text, left to right inside any language (a Thai sentence must not reorder it). `white-space: pre` keeps
 * single inner spaces (names with edge, only or doubled spaces never get here: see `unsafeName`); the full text is in
 * the title, and the bdi itself truncates inside its column (its box is clipped, so it never overlaps its neighbours).
 */
function Path({ text, className = "" }: { text: string; className?: string }) {
  return <span className={`block min-w-0 max-w-full ${className}`} title={text}><bdi dir="ltr" className="block overflow-hidden text-ellipsis whitespace-pre">{text}</bdi></span>;
}

/** The lines for what a list cannot show: more / unlisted / outside / unshown, or Read only. Fixed keys only. */
function FixedLines({ group, showPaths, hidden }: { group: ChangesGroup; showPaths: boolean; hidden: number }) {
  const { t } = useTranslation();
  const { changes } = group;
  if (group.readOnly) return <p className="px-2.5 text-sm text-muted">{t("workspace.changes.read_only")}</p>;
  if (!changes) return null;
  const unshown = changes.unshown + hidden;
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

function FileRow({ path }: { path: string }) {
  const { t } = useTranslation();
  const { dir, name } = splitPath(path);
  return (
    <li className="grid min-h-[52px] grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-3 rounded-[10px] px-2.5 py-1.5 hover:bg-card">
      <span aria-hidden="true" className="grid h-8 w-8 place-items-center rounded-[7px] bg-ctl-h text-text2"><Icon name="doc" size={16} /></span>
      <span className="flex min-w-0 flex-col">
        <Path text={name} className="font-[550]" />
        {dir ? <Path text={dir} className="font-mono text-xs text-muted" /> : <span className="truncate text-xs text-muted">{t("changes.folder_root")}</span>}
      </span>
      <span className="shrink-0 whitespace-nowrap rounded-full bg-accent/[.12] px-2.5 py-0.5 text-xs font-semibold text-accent-t">{t("changes.changed")}</span>
    </li>
  );
}

function FolderCards({ files, labelledBy }: { files: string[]; labelledBy: string }) {
  const { t } = useTranslation();
  return (
    <ul role="list" aria-labelledby={labelledBy} className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2.5 px-2.5">
      {byFolder(files).map(({ dir, count }) => (
        <li key={dir} className="flex min-w-0 flex-col gap-1 rounded-[14px] border border-line bg-card p-2.5">
          <span className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="text-accent"><Icon name="folder" size={15} /></span>
            {dir ? <Path text={dir} className="min-w-0 flex-1 text-[12.5px] font-semibold" /> : <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold">{t("changes.folder_root")}</span>}
          </span>
          <span className="text-xs text-muted">{t("changes.group_count", { count })}</span>
        </li>
      ))}
    </ul>
  );
}

function Group({ group, view, showPaths }: { group: ChangesGroup; view: View; showPaths: boolean }) {
  const { t } = useTranslation();
  const tabTitle = useTabTitle();
  const stateLabel = useStateLabel();
  const headingId = useId();
  const total = groupTotal(group.changes);
  const { files, hidden } = group.changes ? listable(group.changes) : { files: [], hidden: 0 };
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-1.5 pb-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2.5 px-2.5 pb-1.5 pt-3.5">
        <StatusIcon state={group.state} />
        <h2 id={headingId} title={tabTitle(group.number, group.folder)} className="m-0 min-w-0 max-w-full truncate text-sm font-semibold">
          {tabTitle(group.number, group.folder)}
          <span className="sr-only">{`, ${stateLabel(group.state)}`}</span>
        </h2>
        <span className="text-[13px] text-muted">{group.readOnly ? t("safety.read_only") : t("changes.group_count", { count: total })}</span>
        <span className="flex-1" />
        {total > 0 && <UndoAll />}
      </div>
      {showPaths && files.length > 0 && !group.readOnly && (
        view === "files"
          ? <ul role="list" aria-labelledby={headingId}>{files.map((file) => <FileRow key={file} path={file} />)}</ul>
          : <FolderCards files={files} labelledBy={headingId} />
      )}
      <FixedLines group={group} showPaths={showPaths} hidden={showPaths ? hidden : 0} />
    </section>
  );
}

/**
 * Changes (v6 P0-6, honest data). Per open task: what chela's own file tools changed, from each task's latest
 * `changed_files`. The bridge sends names (and no action, size or diff), so a row says only "Changed"; preview and Undo
 * are said to need a chela update. Names appear only when `showPaths` is on, as text in `<bdi dir="ltr">`.
 */
export function Changes({ showPaths = SHOW_PATHS }: { showPaths?: boolean } = {}) {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const { changeGroups } = useSection();
  const tabTitle = useTabTitle();
  const [view, setView] = useState<View>("files");
  const [pick, setPick] = useState(ALL);
  const filterId = useId();
  const segs = useRef<(HTMLButtonElement | null)[]>([]);
  // A task that closed since it was picked falls back to all tasks.
  const task = changeGroups.some((group) => group.id === pick) ? pick : ALL;
  const shown = task === ALL ? changeGroups : changeGroups.filter((group) => group.id === task);
  const total = totalOf(changeGroups);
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
              <span className="text-[13px] text-muted max-[1100px]:hidden">{t("changes.intro")}</span>
            </div>
            <div role="group" aria-label={t("changes.view")} className="inline-flex flex-wrap rounded-[9px] bg-bg p-[3px]">
              {views.map(({ id, label }, index) => (
                <button key={id} ref={(el) => { segs.current[index] = el; }} type="button" aria-pressed={view === id} onClick={() => setView(id)}
                  onKeyDown={(event) => onSegKey(event, index)}
                  className={`min-h-[28px] whitespace-nowrap rounded-[7px] px-3 text-[12.5px] font-medium hover:text-fg ${view === id ? "bg-ctl-h text-fg shadow-[inset_0_-2px_0_hsl(var(--accent))]" : "text-muted"}`}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <label htmlFor={filterId} className="sr-only">{t("changes.task_filter")}</label>
            <select id={filterId} value={task} onChange={(event) => setPick(event.target.value)}
              className="min-h-[34px] w-[260px] min-w-[190px] max-w-full rounded-[10px] border border-control bg-ctl px-3 text-sm text-fg">
              <option value={ALL}>{t("changes.all_tasks")}</option>
              {changeGroups.map((group) => <option key={group.id} value={group.id}>{tabTitle(group.number, group.folder)}</option>)}
            </select>
            <p role="status" className="m-0 min-w-0 text-[13px] text-muted">{total > 0 || somethingElse ? t("changes.total", { count: total }) : t("changes.none")}</p>
          </div>
        </div>
        <div role="region" aria-label={t("changes.list_label")} tabIndex={0}
          className="min-h-0 flex-1 overflow-auto px-4 pb-[60px] pt-3 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2">
          {shown.length === 0
            ? <p className="m-3 rounded-[14px] border border-dashed border-line2 p-[22px] text-center text-muted">{t("changes.no_tasks")}</p>
            : shown.map((group) => <Group key={group.id} group={group} view={view} showPaths={showPaths} />)}
          <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-line bg-card px-3.5 py-2.5 text-[13px] text-text2">
            <span aria-hidden="true" className="mt-0.5 text-muted"><Icon name="info" /></span>
            <span>{t("changes.note")}</span>
          </div>
        </div>
      </div>
      <aside aria-label={t("changes.preview_label")}
        className="flex w-[360px] min-w-[280px] shrink flex-col border-s border-line bg-panel max-[1100px]:w-[300px]">
        <div className="m-6 rounded-[14px] border border-dashed border-line2 p-[22px] text-center">
          <span className="mb-2 inline-block rounded-full bg-ctl-h px-[9px] py-0.5 text-xs font-semibold text-text2">{t("tabs.soon")}</span>
          <p className="m-0 font-semibold text-text2">{t("changes.preview_needs_update")}</p>
          <p className="mb-0 mt-1 text-[13px] text-muted">{t("changes.preview_why")}</p>
        </div>
      </aside>
    </div>
  );
}
