import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { desktopInvoke } from "../bridge/desktop";
import { IMPORT_BATCH, IMPORT_TOTAL_MAX, scanSources, type FoundChat, type Scan, type SourceId } from "../bridge/chat-sources";
import { CLOSED_LIMIT } from "../bridge/closed-tasks";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Checkbox } from "../ui/Checkbox";
import { Field } from "../ui/Field";
import { ScrollFade } from "../ui/ScrollFade";
import { Segmented } from "../ui/Segmented";
import { Select } from "../ui/Select";
import { Notice } from "../ui/Notice";
import { unsafeTitle } from "./drawable";
import { matches } from "./match";
import { Icon } from "../ui/icons";
import type { ChatImportControl } from "./chat-history";
import type { FoundResult } from "./import-chat";

const P = "settings.history.";
const HEADING = "m-0 text-xs font-semibold uppercase tracking-[.04em] text-muted";
const SOURCES: readonly SourceId[] = ["terminal", "claude_code", "codex"];
// Product names are not translated.
const NAME = { claude_code: "Claude Code", codex: "Codex" } as const;

type Phase = "looking" | "ready" | "unavailable" | "none";
/** More rows than this and the list gets a find field. */
const FIND_OVER = 20;
/** How long typing in find must pause before the count is announced; the list itself narrows at once. */
const ANNOUNCE_MS = 500;
type Provider = "all" | SourceId;
/** The folder filter: every folder, the chats without one, or one folder name. */
type FolderChoice = { kind: "all" } | { kind: "none" } | { kind: "name"; name: string };
const ALL_FOLDERS: FolderChoice = { kind: "all" };
const folderKey = (c: FolderChoice) => (c.kind === "name" ? `f:${c.name}` : c.kind);
const folderOf = (row: FoundChat): string | null => row.folder;
/** `carried`: a picker opened after the import began reports it: the ticks of the scan it was started from are not here, so it cannot say the rest are still selected. */
type Outcome = { kind: "done"; ok: number; total: number; large: number; gone: number } | { kind: "stopped"; why: "cancelled" | "interrupted"; ok: number; total: number; failed: number; large: number; gone: number; carried?: true } | { kind: "retry" } | null;
type Ended = Awaited<ReturnType<NonNullable<ChatImportControl["importFoundBatch"]>>>;
/** What an import came to, as the line under the list. `asked`: how many chats were sent. */
function outcomeOf(answer: Ended, asked: number, carried: boolean): Exclude<Outcome, null> {
  if (typeof answer === "string") return { kind: "retry" };
  const total = asked - answer.already.length;
  if (answer.cancelled || answer.interrupted) {
    return { kind: "stopped", why: answer.cancelled ? "cancelled" : "interrupted", ok: answer.added.length, total, failed: answer.failed, large: answer.tooLarge, gone: answer.gone, ...(carried && { carried: true as const }) };
  }
  return { kind: "done", ok: answer.added.length, total, large: answer.tooLarge, gone: answer.gone };
}

/** The line after a batch. A chat the host refused as too large is said so (#523); the rest of the misses read "couldn't be read". Two reasons get one count each. */
function summary(done: { ok: number; total: number; large: number }, t: TFunction): string {
  if (done.ok === done.total) return t(`${P}imported`, { count: done.ok });
  const unread = done.total - done.ok - done.large;
  if (done.large === 0) return t(`${P}imported_partial`, { count: unread, ok: done.ok, total: done.total });
  if (unread <= 0) return t(`${P}imported_large`, { count: done.large, ok: done.ok, total: done.total });
  return t(`${P}imported_mixed`, { large: done.large, unread, ok: done.ok, total: done.total });
}
/** The line after an import that stopped early: how far it got, what was missed in the batches that were read, and that the rest are still ticked. */
function stopped(done: { why: "cancelled" | "interrupted"; ok: number; total: number; failed: number; large: number; carried?: true }, t: TFunction): string {
  return [
    t(`${P}${done.why}`, { ok: done.ok, total: done.total }),
    done.failed > 0 && t(`${P}miss_failed`, { count: done.failed }),
    done.large > 0 && t(`${P}miss_large`, { count: done.large }),
    done.carried !== true && t(`${P}not_sent`),
  ].filter(Boolean).join(" ");
}
type Answer = Awaited<ReturnType<typeof scanSources>>;

/**
 * The import picker (#492): Terminal, Claude Code and Codex chats on this Mac, found by the desktop. Nothing here ever shows or logs a path; a
 * chat title is the person's own text (rule #21), so it is drawn but never logged. Off the desktop the scan answers `null` and only the intro
 * and the children (the "Choose a file instead…" link) are shown. The batch itself is owned by the deck (`importFoundBatch`), so this component
 * only drives what is on screen: leaving the tab never drops a finished batch. `rescanKey` changes when the chats were cleared: the list is then old.
 */
export function ChatImport({ importer, fallbackIntro, rescanKey = 0, children }: { importer: ChatImportControl; fallbackIntro: string; rescanKey?: number; children: ReactNode }) {
  const { t, i18n } = useTranslation();
  const sourceName = (source: SourceId) => source === "terminal" ? t(`${P}source_terminal`) : NAME[source];
  const importFoundBatch = importer.importFoundBatch;
  const offered = importFoundBatch !== undefined && desktopInvoke() !== undefined;
  const [phase, setPhase] = useState<Phase>(offered ? "looking" : "none");
  const [scan, setScan] = useState<Scan | null>(null);
  const [enabled, setEnabled] = useState<ReadonlySet<SourceId>>(new Set(SOURCES));
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [done, setDone] = useState<ReadonlySet<number>>(new Set());
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [working, setWorking] = useState(false);
  const [query, setQuery] = useState("");
  // The announcement of how many chats are shown: typing is announced once it settles (about half a second), a provider change at once.
  const [settled, setSettled] = useState("");
  const [announced, setAnnounced] = useState<{ n: number; count: number } | null>(null);
  const [provider, setProvider] = useState<Provider>("all");
  const [folderChoice, setFolderChoice] = useState<FolderChoice>(ALL_FOLDERS);
  const [refreshing, setRefreshing] = useState(false);
  const alive = useRef(true);
  const latest = useRef(0);
  const listed = useRef(false);
  const inflight = useRef<Promise<Answer> | null>(null);
  const seenKey = useRef(rescanKey);
  const wasBatching = useRef(importer.batching === true);
  // This picker opened while an import (started by an earlier one) was running: it reports that import's end (#541).
  const inherited = useRef(importer.batching === true);
  // A scan asked for during an import waits for its end: a scan in between would renumber the chats the import is still sending.
  const deferred = useRef<false | "plain" | "fresh">(false);
  const batchingNow = useRef(importer.batching === true);
  batchingNow.current = importer.batching === true;
  const hadCancel = useRef(false);
  const cancelFocused = useRef(false);
  const resultLine = useRef<HTMLParagraphElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const capId = useId();
  const findId = useId();
  const folderId = useId();

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // One scan at a time: a second look while one is running (Strict Mode mounts twice, a fast second click) shares its answer instead of asking the
  // desktop again, which would answer busy.
  const request = useCallback((fresh = false): Promise<Answer> => {
    if (fresh && inflight.current) {
      // The chats were cleared while a scan ran: its answer may still list them. One new scan goes out after it settles.
      const call: Promise<Answer> = inflight.current.then(() => scanSources(SOURCES), () => scanSources(SOURCES)).finally(() => { if (inflight.current === call) inflight.current = null; });
      inflight.current = call;
    } else if (!inflight.current) {
      const call: Promise<Answer> = scanSources(SOURCES).finally(() => { if (inflight.current === call) inflight.current = null; });
      inflight.current = call;
    }
    return inflight.current;
  }, []);

  const look = useCallback(async (fresh = false) => {
    if (batchingNow.current) { deferred.current = fresh || deferred.current === "fresh" ? "fresh" : "plain"; return; }
    const mine = ++latest.current;
    // With a list on screen it stays (and the last result line with it) until the new one replaces rows and scan token together.
    if (listed.current) setRefreshing(true); else setPhase("looking");
    const found = await request(fresh);
    if (!alive.current || mine !== latest.current) return;
    setRefreshing(false);
    if (found === null) { listed.current = false; setPhase("none"); return; }
    if (found === "busy" || found === "unavailable") { listed.current = false; setPhase("unavailable"); return; }
    listed.current = true;
    setScan(found);
    setEnabled(new Set(found.sources.filter((s) => s.status === "found" && s.count > 0).map((s) => s.source)));
    // A tick belongs to the scan it was made in.
    setSelected(new Set());
    setDone(new Set());
    setPhase("ready");
  }, [request]);
  useEffect(() => { if (offered) void look(); }, [offered, look]);
  useEffect(() => {
    if (rescanKey !== seenKey.current) { seenKey.current = rescanKey; if (offered) void look(true); }
  }, [rescanKey, offered, look]);
  // The deck keeps how the last import ended until a picker shows it: one opened after it finished reports it at once; one opened during it, when it ends.
  const adopt = useCallback((found: FoundResult | null | undefined) => {
    if (!found) return;
    setOutcome(outcomeOf(found.answer, found.asked, true));
    importer.ackResult?.();
  }, [importer]);
  const opened = useRef(importer.result ?? null);
  const reportedAtOpen = useRef(false);
  useEffect(() => {
    if (reportedAtOpen.current || inherited.current) return;
    reportedAtOpen.current = true;
    adopt(opened.current);
  }, [adopt]);
  // An import that was running when the tab opened has no scan yet (it waited): scan once it is over, so the list says which chats are kept now.
  // A scan that came back busy (a request was in flight) is looked at again too.
  useEffect(() => {
    const now = importer.batching === true;
    if (wasBatching.current && !now) {
      if (offered && (deferred.current !== false || phase === "unavailable")) { const fresh = deferred.current === "fresh"; deferred.current = false; void look(fresh); }
      if (inherited.current) { inherited.current = false; adopt(importer.result); }
    }
    wasBatching.current = now;
  }, [importer.batching, importer.result, phase, offered, look, adopt]);

  // `inList`: the rows of the ticked sources. The selection lives here, so find and the provider filter only narrow what is drawn.
  const inList = useMemo(() => (scan?.rows ?? []).filter((row) => enabled.has(row.source)), [scan, enabled]);
  const importable = (row: FoundChat) => !row.imported && !done.has(row.id);
  const ticked = inList.filter((row) => selected.has(row.id) && importable(row));
  const listedSources = SOURCES.filter((source) => inList.some((row) => row.source === source));
  const showSourceFilter = listedSources.length >= 2;
  const showFind = inList.length > FIND_OVER;
  const view = showSourceFilter && provider !== "all" && listedSources.includes(provider) ? provider : "all";
  // Find matches the title the row shows (localized "Untitled chat" included), never a title the row refuses to draw.
  const titleOf = useCallback((row: FoundChat) => (row.title !== null && row.title.trim() !== "" && !unsafeTitle(row.title) ? row.title : t(`${P}untitled`)), [t]);
  const inFolder = (row: FoundChat, pick: FolderChoice) => pick.kind === "all" || (pick.kind === "none" ? folderOf(row) === null : folderOf(row) === pick.name);
  const narrow = useCallback((who: Provider, text: string, pick: FolderChoice) => inList.filter((row) => (who === "all" || row.source === who) && inFolder(row, pick) && (!showFind || matches(text, titleOf(row)))), [inList, showFind, titleOf]);
  // The folders of the listed chats, most chats first (then by name; the order never changes with the other filters), and whether some chat has none.
  // The counts are what the select will show with the provider filter and find as they are now. A chosen folder that no listed chat has any more is "all".
  const folders = useMemo(() => {
    const totals = new Map<string, number>();
    let hasNone = false;
    for (const row of inList) { const name = folderOf(row); if (name === null) hasNone = true; else totals.set(name, (totals.get(name) ?? 0) + 1); }
    const now = new Map<string, number>();
    let without = 0;
    for (const row of narrow(view, query, ALL_FOLDERS)) { const name = folderOf(row); if (name === null) without += 1; else now.set(name, (now.get(name) ?? 0) + 1); }
    const named = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], i18n.language)).map(([name]): [string, number] => [name, now.get(name) ?? 0]);
    return { named, without, hasNone };
  }, [inList, narrow, view, query, i18n.language]);
  const showFolders = folders.named.length > 0;
  const folder: FolderChoice = !showFolders ? ALL_FOLDERS
    : folderChoice.kind === "name" && !folders.named.some(([name]) => name === folderChoice.name) ? ALL_FOLDERS
    : folderChoice.kind === "none" && !folders.hasNone ? ALL_FOLDERS : folderChoice;
  const shown = useMemo(() => narrow(view, query, folder), [narrow, view, query, folder]);
  const capped = ticked.length >= IMPORT_TOTAL_MAX;
  const foundSources = new Set((scan?.sources ?? []).filter((s) => s.status === "found" && s.count > 0).map((s) => s.source));
  const empty = phase === "ready" && (foundSources.size === 0 || (scan?.rows.length ?? 0) === 0);
  const importing = working || importer.batching === true;
  // Not while importing: the chats kept so far are already in `saved`, so the sum would count them twice.
  const evicts = !importing && ticked.length > 0 && ticked.length + (importer.saved ?? 0) > CLOSED_LIMIT;
  const progress = importer.progress ?? null;
  // Cancel stays in place for the whole of a multi-batch import (so focus on it is never lost); it only acts while another batch is still to come.
  const canCancel = progress !== null && progress.total > IMPORT_BATCH;
  const cancelLive = progress !== null && !progress.stopping && progress.done + IMPORT_BATCH < progress.total;
  // The import ends and Cancel goes with it. If focus was on it, it goes to the result line here, in the same commit: the deck's own fallback (to New task)
  // only acts when focus has nowhere to be, and it runs after this (#541).
  const cancelShown = progress !== null && canCancel;
  useLayoutEffect(() => {
    if (hadCancel.current && !cancelShown && cancelFocused.current && (document.activeElement === document.body || !document.activeElement)) resultLine.current?.focus();
    if (!cancelShown) cancelFocused.current = false;
    hadCancel.current = cancelShown;
  });
  // Until the stored chats are counted the warning above could miss an eviction: no batch starts (#511).
  // One Cancel for the import, in the list (beside the count) and, back on the tab mid-import (#545), under the progress line.
  const cancelButtonEl = (
    <Button ref={cancelButton} variant="secondary" size="sm" data-import-cancel aria-disabled={!cancelLive || undefined}
      onFocus={() => { cancelFocused.current = true; }} onBlur={(event) => { if (event.currentTarget.isConnected) cancelFocused.current = false; }}
      onClick={() => { if (cancelLive) importer.cancel?.(); }}>{t(`${P}cancel`)}</Button>
  );
  const counted = importer.ready !== false;
  const idle = !importing && !refreshing;
  // The live region below is mounted (empty) from the start, so a change in it is announced: first that the saved chats are
  // being checked, then that Import is available once they are (only if the person was told it was not).
  const listShown = phase === "ready" && !!scan && !empty;
  const [waited, setWaited] = useState(false);
  useEffect(() => { if (listShown && !counted) setWaited(true); }, [listShown, counted]);
  const readyNote = !listShown ? "" : !counted ? t(`${P}counting`) : waited ? t(`${P}import_ready`) : "";

  const date = useMemo(() => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium" }), [i18n.language]);
  const size = (bytes: number) => bytes < 1024 * 1024
    ? new Intl.NumberFormat(i18n.language, { style: "unit", unit: "kilobyte", maximumFractionDigits: 0 }).format(Math.max(1, Math.round(bytes / 1024)))
    : new Intl.NumberFormat(i18n.language, { style: "unit", unit: "megabyte", maximumFractionDigits: 1 }).format(bytes / (1024 * 1024));

  useEffect(() => {
    if (query === settled) return;
    const timer = window.setTimeout(() => { setSettled(query); setAnnounced((now) => ({ n: (now?.n ?? 0) + 1, count: narrow(view, query, folder).length })); }, ANNOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, settled, narrow, view, folder]);

  const toggle = (id: number, on: boolean) => setSelected((now) => {
    const next = new Set(now);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  const toggleSource = (source: SourceId, on: boolean) => {
    setEnabled((now) => { const next = new Set(now); if (on) next.add(source); else next.delete(source); return next; });
    if (!on) setProvider("all");
    if (!on) setSelected((now) => new Set([...now].filter((id) => scan?.rows.find((row) => row.id === id)?.source !== source)));
  };
  // Acts on what is shown and keeps what is already ticked, up to the cap.
  const selectNew = () => {
    if (importing) return;
    const next = new Set(ticked.map((row) => row.id));
    for (const row of shown) if (next.size < IMPORT_TOTAL_MAX && importable(row)) next.add(row.id);
    setSelected(next);
  };

  const run = async () => {
    if (!idle || !counted || !scan || !importFoundBatch || ticked.length === 0) return;
    // The batch goes out newest chat first (the chat's own modified date, ties by the title shown), so Home lists them in that order.
    const ids = [...ticked].sort((a, b) => b.modified - a.modified || titleOf(a).localeCompare(titleOf(b), i18n.language) || a.id - b.id).map((row) => row.id);
    setWorking(true);
    setOutcome(null);
    const answer = await importFoundBatch(scan.scan, ids);
    // Whatever this component does next, the deck has already kept every chat that was read.
    if (!alive.current) return;
    setWorking(false);
    if (typeof answer === "string") { setOutcome({ kind: "retry" }); importer.ackResult?.(); return; }
    setDone((now) => new Set([...now, ...answer.added, ...answer.already]));
    // Stopped (by the person, or because the host could not answer): the chats not read stay ticked, so the person can carry on.
    if (answer.cancelled || answer.interrupted) setSelected(new Set(answer.unread));
    else setSelected(new Set());
    // Every ticked chat may have been kept already: that is said too (a fixed line), the rows now read Already imported.
    setOutcome(outcomeOf(answer, ids.length, false));
    // This picker reported it: the deck need not keep it for another one.
    importer.ackResult?.();
    // The Import and Cancel buttons are disabled or gone now: the result is where attention goes, but only if the person did not move on.
    requestAnimationFrame(() => {
      const at = document.activeElement;
      if (at === runButton.current || (at !== null && at === cancelButton.current) || at === document.body) resultLine.current?.focus();
    });
  };

  if (phase === "none") return <>{fallbackIntro && <p className="m-0 text-13 text-muted">{fallbackIntro}</p>}{children}</>;

  // Asking for a new scan is the person moving on: an import result the deck still holds (no picker has shown it) is dropped, so an old line never sits under the fresh list.
  const recheck = () => { if (idle) { importer.ackResult?.(); void look(); } };
  const again = (
    <Button variant="ghost" size="sm" data-import-refresh aria-disabled={!idle || undefined} onClick={recheck}>{t(`${P}again`)}</Button>
  );
  return (
    <>
      <p className="m-0 text-13 text-muted">{t(`${P}find_intro`)}</p>
      {/* While an import (begun by an earlier picker) is running there is no scan yet: say how far it is instead. */}
      {phase === "looking" && <p role="status" data-import-looking className="m-0 text-13 text-muted">{progress !== null && importer.batching === true ? t(`${P}${progress.stopping ? "stopping" : "progress"}`, { done: progress.done, total: progress.total }) : t(`${P}looking`)}</p>}
      {phase === "looking" && progress !== null && importer.batching === true && canCancel && <div>{cancelButtonEl}</div>}
      {phase === "unavailable" && (
        <Notice tone="warn" shape="strip" role="status" data-import-unavailable
          action={<Button variant="secondary" size="sm" data-import-again aria-disabled={!idle || undefined} onClick={recheck}>{t(`${P}again`)}</Button>}>
          {t(`${P}unavailable`)}
        </Notice>
      )}
      {phase === "ready" && scan && (
        <>
          {scan.partial && <p data-import-partial className="m-0 text-13 text-muted">{t(`${P}partial`)}</p>}
          <h3 className={HEADING}>{t(`${P}sources`)}</h3>
          <Card variant="list" role="group" aria-label={t(`${P}sources`)} data-import-sources>
            {SOURCES.map((source) => {
              const found = foundSources.has(source);
              const count = scan.sources.find((s) => s.source === source)?.count ?? 0;
              return (
                <div key={source} className="px-3.5 py-2.5">
                  <Checkbox checked={found && enabled.has(source)} disabled={!found} aria-disabled={importing || undefined} onChange={(on) => toggleSource(source, on)} data-import-source={source}
                    label={found ? `${sourceName(source)} — ${t(`${P}source_count`, { count })}` : sourceName(source)}
                    description={found ? undefined : t(`${P}not_found`)} />
                </div>
              );
            })}
          </Card>
          {empty ? (
            <Card variant="dashed" pad="lg" data-import-empty className="flex flex-col gap-2">
              <strong className="text-sm font-semibold text-fg">{t(`${P}empty_title`)}</strong>
              <span className="text-13">{t(`${P}empty_body`)}</span>
              <span className="text-13">{t(`${P}empty_none`)}</span>
              <div><Button variant="secondary" size="sm" data-import-again aria-disabled={!idle || undefined} onClick={recheck}>{t(`${P}again`)}</Button></div>
            </Card>
          ) : (
            <>
              <h3 className={HEADING}>{t(`${P}list_heading`)}</h3>
              <Card variant="plain" pad="sm" className="flex flex-col gap-2" data-import-list>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 text-sm font-semibold text-fg">{t(`${P}found`, { count: shown.length })}</span>
                  <Button variant="secondary" size="sm" data-import-select-new aria-disabled={importing || undefined} onClick={selectNew}>{t(`${P}select_new`)}</Button>
                  {ticked.length > 0 && <Button variant="ghost" size="sm" data-import-select-none aria-disabled={importing || undefined} onClick={() => { if (!importing) setSelected(new Set()); }}>{t(`${P}select_none`)}</Button>}
                  {again}
                </div>
                {(showFind || showSourceFilter || showFolders) && (
                  <div role="search" className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    {showFind && (
                      <div className="flex min-w-[180px] flex-1 flex-col gap-1">
                        <label htmlFor={findId} className="text-13 text-muted">{t(`${P}find_label`)}</label>
                        <Field id={findId} type="text" size="sm" value={query} data-import-find autoComplete="off" spellCheck={false}
                          placeholder={t(`${P}find_placeholder`)} onChange={(event) => setQuery(event.target.value)} />
                      </div>
                    )}
                    {showFolders && (
                      <div className="flex min-w-0 flex-col gap-1">
                        <label htmlFor={folderId} className="text-13 text-muted">{t(`${P}folder_label`)}</label>
                        <Select id={folderId} data-import-folder value={folderKey(folder)} wrapperClassName="min-w-0" className="min-w-0 max-w-[200px] overflow-hidden text-ellipsis whitespace-nowrap"
                          onChange={(event) => {
                            const key = event.target.value;
                            const next: FolderChoice = key === "all" ? ALL_FOLDERS : key === "none" ? { kind: "none" } : { kind: "name", name: key.slice(2) };
                            setFolderChoice(next);
                            setSettled(query);
                            setAnnounced((now) => ({ n: (now?.n ?? 0) + 1, count: narrow(view, query, next).length }));
                          }}>
                          <option value="all">{t(`${P}folder_all`)}</option>
                          {folders.named.map(([name, n]) => <option key={name} value={`f:${name}`} disabled={n === 0 && !(folder.kind === "name" && folder.name === name)}>{`${name} (${n})`}</option>)}
                          {folders.hasNone && <option value="none" disabled={folders.without === 0 && folder.kind !== "none"}>{`${t(`${P}folder_none`)} (${folders.without})`}</option>}
                        </Select>
                      </div>
                    )}
                    {showSourceFilter && (
                      <Segmented<Provider> kind="radio" name="history-provider" aria-label={t(`${P}provider_label`)} data-import-provider value={view} onChange={(next) => { setProvider(next); setSettled(query); setAnnounced((now) => ({ n: (now?.n ?? 0) + 1, count: narrow(next, query, folder).length })); }}
                        options={[{ value: "all", label: t(`${P}provider_all`) }, ...listedSources.map((source) => ({ value: source, label: sourceName(source) }))]} />
                    )}
                  </div>
                )}
                {/* Always mounted: after the person has used find or the filter, a change says how many chats are shown (a repeated count differs by a space, so it is read again). */}
                <p role="status" data-import-announce className="sr-only">{announced ? t(`${P}find_shown`, { count: announced.count }) + (announced.n % 2 === 0 ? "\u00a0" : "") : ""}</p>
                {shown.length === 0 ? (
                  <p data-import-none className="m-0 py-2 text-13 text-muted">{t(`${P}find_none`)}</p>
                ) : (
                  <ScrollFade role="group" aria-label={t(`${P}list_heading`)} data-import-scroll className="max-h-[300px] overflow-y-auto">
                    <div className="flex flex-col divide-y divide-row-line">
                      {shown.map((row) => {
                    const already = !importable(row);
                    const on = selected.has(row.id) && !already;
                    const blocked = !on && capped;
                    const badge = `import-already-${row.id}`;
                    const chipId = `import-folder-${row.id}`;
                    const title = titleOf(row);
                    const place = folderOf(row);
                    return (
                      <div key={row.id} data-import-row={row.id} className="flex items-center gap-3 py-2">
                        <Checkbox checked={on} className="min-w-[120px] flex-[1_1_auto]" onChange={(next) => toggle(row.id, next)}
                          aria-disabled={already || blocked || importing || undefined} aria-describedby={[chipId, already ? badge : blocked ? capId : undefined].filter(Boolean).join(" ")}
                          label={<span title={title} className={`line-clamp-2 [overflow-wrap:anywhere] [&:lang(th)]:leading-[1.6] ${already ? "text-dim" : ""}`}>{title}</span>} />
                        <Badge data-import-folder-chip tone={already ? "inert" : "neutral"} id={chipId} className="min-w-[66px] max-w-[150px] shrink-[1000000] overflow-hidden" {...(place !== null && { title: `~/…/${place}` })}>
                          <Icon name="folder" size={12} />
                          <span className="sr-only">{t(`${P}folder_label`)}: </span>
                          <bdi dir="auto" className="block min-w-0 truncate">{place ?? t(`${P}folder_none`)}</bdi>
                        </Badge>
                        <Badge>{sourceName(row.source)}</Badge>
                        <span className="shrink-0 text-13 text-muted">{date.format(new Date(row.modified))}</span>
                        {row.bytes !== undefined && <span data-import-size className="hidden shrink-0 text-13 text-muted sm:inline">{size(row.bytes)}</span>}
                        {already && <Badge id={badge} tone="ok">{t(`${P}already`)}</Badge>}
                      </div>
                    );
                  })}
                </div>
                  </ScrollFade>
                )}
                {/* Always mounted, so each step of an import is announced (politely) as it changes. */}
                <p role="status" data-import-progress className={progress === null ? "sr-only" : "m-0 text-13 text-muted"}>
                  {progress === null ? "" : progress.stopping ? t(`${P}stopping`, { done: progress.done, total: progress.total }) : t(`${P}progress`, { done: progress.done, total: progress.total })}
                </p>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <div role="status" className="flex min-w-0 flex-1 flex-col text-13 text-muted">
                    <span data-import-selected>{t(`${P}selected`, { count: ticked.length })}</span>
                    {capped && <span id={capId} data-import-cap className="text-warn">{t(`${P}cap`, { max: IMPORT_TOTAL_MAX })}</span>}
                    {!counted && <span data-import-counting aria-hidden="true">{t(`${P}counting`)}</span>}
                    {evicts && <span data-import-evict>{t(`${P}evict`, { max: CLOSED_LIMIT })}</span>}
                  </div>
                  {progress !== null && canCancel && cancelButtonEl}
                  <Button ref={runButton} variant="primary" size="sm" data-import-run disabled={!counted || undefined} aria-disabled={ticked.length === 0 || !idle || !counted || undefined}
                    onClick={() => void run()}>
                    {ticked.length === 0 ? t(`${P}import_none`) : t(`${P}import_button`, { count: ticked.length })}
                  </Button>
                </div>
              </Card>
            </>
          )}
        </>
      )}
      <p role="status" data-import-ready className="sr-only">{readyNote}</p>
      {/* Always mounted so the result is announced when it appears. It stays through a refresh of the list. */}
      <p ref={resultLine} tabIndex={-1} role="status" data-import-result
        className={outcome === null ? "sr-only" : outcome.kind === "retry" || outcome.ok < outcome.total ? "m-0 text-13 text-warn" : "m-0 text-13 text-muted"}>
        {outcome === null ? "" : outcome.kind === "retry" ? t(`${P}import_retry`)
          : outcome.kind === "stopped" ? stopped(outcome, t) + (outcome.gone > 0 ? ` ${t(`${P}stale`)}` : "")
          : outcome.total === 0 ? t(`${P}already`)
          : summary(outcome, t) + (outcome.gone > 0 ? ` ${t(`${P}stale`)}` : "")}
      </p>
      {children}
    </>
  );
}
