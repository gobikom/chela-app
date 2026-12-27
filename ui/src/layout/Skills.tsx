import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import { NameList } from "./NameList";
import { NOTE, SECTION, skillsOffered } from "./screen";
import { Card } from "../ui/Card";
import { Notice } from "../ui/Notice";
import { ImportSkillButton, ImportSkillNotice, ImportSkillSheet, useImportSkill, type Imported } from "./ImportSkill";
import { BuiltinRow, SkillListError, SkillStatus, SwitchRow, UnknownRow, useSkillSwitches } from "./skill-switches";
import { Disclosure } from "../ui/Disclosure";
import type { SkillSource } from "../protocol";
import { SkillDetails } from "./SkillDetails";
import type { Switches } from "./skill-switches";

/**
 * Rule #21: skill names are user or third-party text. chela sends them in `process_start` (#222); the bridge and the
 * UI check each name against `^[a-z0-9][a-z0-9:_-]{0,63}$`, and the owner approved showing them. They are never logged.
 * Tests can still turn them off through the `showNames` prop.
 */
export const SHOW_SKILL_NAMES = true;

/** The groups, in the order shown (mockup G-A): chela's own `source` values, nothing guessed. */
export const GROUPS: readonly SkillSource[] = ["project_skills", "project_commands", "other"];

/**
 * Skills of the visible task: how many chela loaded, their names grouped by where chela found them, and a details view per
 * skill (name, source, fixed "where it comes from" text, its own description). Read-only: no toggles, nothing written.
 */
export function Skills({ showNames = SHOW_SKILL_NAMES }: { showNames?: boolean } = {}) {
  const { t } = useTranslation();
  const { info, skill, store } = useVisibleTask();
  const count = info?.skills ?? null;
  const list = info?.skillList ?? null;
  // "Other source" starts collapsed; the rest open.
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set<string>(["other"]));
  const root = useRef<HTMLDivElement>(null);
  // The on/off switches (#225): only where the desktop can list this folder's skills through chela. Otherwise the screen is the read-only one below.
  const { sw, listError, reload } = useSkillSwitches(info?.folder ?? null, showNames);
  // "Import skill…" (#225): offered only where the desktop says this chela can import.
  const imp = useImportSkill(info?.folder ?? null, showNames, reload);
  const result = imp.result;
  // Focus owed to a row that may not be drawn yet (its list is being read, or its group is only now opening).
  const owed = useRef<{ name: string; on: "row" | "switch"; from: Element | null } | null>(null);
  // The new row is focused once it is listed, and its group is opened for it. No result (dismissed, another folder, a switch change): nothing owed.
  useEffect(() => {
    owed.current = result === null ? null : { name: result.name, on: "row", from: null };
    if (result !== null) setClosed((now) => { const next = new Set(now); next.delete("project_skills"); return next; });
  }, [result]);
  const { trigger } = imp;
  useEffect(() => {
    const want = owed.current;
    if (want === null) return;
    const all = root.current?.querySelectorAll<HTMLElement>(want.on === "row" ? "[data-skill-switches] [data-row]" : "[data-switch]") ?? [];
    const el = [...all].find((item) => (want.on === "row" ? item.dataset.row : item.dataset.switch) === want.name);
    if (!el) return;
    owed.current = null;
    // Only if the person is still where the import left them: never pull focus from somewhere they went.
    const at = document.activeElement;
    if (at === null || at === document.body || at === trigger.current || at === want.from) el.focus();
  });
  // A switch change is the next action: the "New" highlight ends.
  const { clearResult } = imp;
  const switching = sw?.saving ?? null;
  useEffect(() => { if (switching !== null) clearResult(); }, [switching, clearResult]);
  const toSwitch = (name: string) => {
    owed.current = { name, on: "switch", from: document.activeElement };
    setClosed((now) => { const next = new Set(now); next.delete("project_skills"); return next; });
  };
  // The row to give focus back to when the details close (Back or Esc).
  const returnTo = useRef<string | null>(null);
  const detailOpen = showNames && skill !== null;
  useEffect(() => {
    if (detailOpen || returnTo.current === null) return;
    const name = returnTo.current;
    returnTo.current = null;
    const rows = [...(root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
    // The row it was opened from; if it is gone (the list changed meanwhile), the first row, else the first control.
    (rows.find((el) => el.dataset.row === name) ?? rows[0] ?? root.current?.querySelector<HTMLElement>("button"))?.focus();
  }, [detailOpen]);
  // Leaving the tab (or the task) closes an open details view: the row to return to and the groups' open state go with this panel.
  useEffect(() => () => store?.getState().skillClose(), [store]);
  const sourceOf = (name: string): SkillSource => sw?.listing.skills.find((item) => item.name === name)?.source ?? list?.items.find((item) => item.name === name)?.source ?? "other";
  const open = (name: string) => {
    returnTo.current = name;
    store?.getState().skillAsk(name, sourceOf(name) !== "other");
  };
  const back = () => store?.getState().skillClose();
  if (detailOpen) return <div ref={root}><SkillDetails detail={skill} source={sourceOf(skill.name)} onBack={back} sw={sw} /></div>;
  const groups = GROUPS.map((source) => ({ source, names: list?.items.filter((item) => item.source === source).map((item) => item.name) ?? [] })).filter((g) => g.names.length > 0);
  return (
    <div ref={root}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="min-w-0 text-13 text-muted">{t("skills.intro")}</p>
        {imp.supported && <ImportSkillButton imp={imp} />}
      </div>
      {imp.supported && <ImportSkillNotice imp={imp} onSwitch={toSwitch} />}
      {imp.supported && <ImportSkillSheet imp={imp} listing={sw?.listing ?? null} />}
      <h2 className={SECTION}>{t("skills.this_task")}</h2>
      <Card size="sm">
        <p className="font-semibold">
          {count === null ? t("skills.unknown") : count === 0 ? t("skills.count_zero") : t("skills.count", { count })}
        </p>
        {!skillsOffered(info) && <p className="text-muted">{t("skills.agent_model")}</p>}
      </Card>
      {showNames && sw && <Switched sw={sw} closed={closed} setClosed={setClosed} open={open} imported={result} />}
      {showNames && !sw && (
        <>
          <h2 className={SECTION}>{t("skills.names_title")}</h2>
          {listError !== null && <SkillListError code={listError} />}
          {list ? (
            <>
              {groups.map(({ source, names }) => (
                <Disclosure key={source} className="mb-3" label={t(`skills.group_${source}`)} count={names.length} open={!closed.has(source)}
                  onToggle={() => setClosed((now) => { const next = new Set(now); if (!next.delete(source)) next.add(source); return next; })}>
                  <NameList rows={names.map((name) => ({ key: name, name, onOpen: () => open(name) }))} />
                </Disclosure>
              ))}
              {list.hidden > 0 && <p className={NOTE}>{t("skills.hidden", { count: list.hidden })}</p>}
            </>
          ) : (
            <p className="text-sm">{t("skills.names_unavailable")}</p>
          )}
        </>
      )}
      <h2 className={SECTION}>{t("skills.add_title")}</h2>
      <p className="text-sm">{t(imp.supported ? "skills.imp.add" : "skills.add")}</p>
      {/* Where chela's "/" list is not offered (Claude Code model, older chela), "start your message with /" would promise what is not there. */}
      {skillsOffered(info) && (
        <>
          <h2 className={SECTION}>{t("skills.use_title")}</h2>
          <p className="text-sm">{t("skills.use")}</p>
        </>
      )}
      <p className={NOTE}>{t("skills.builtin")}</p>
      {!showNames && <p className={NOTE}>{t("skills.names_hidden")}</p>}
    </div>
  );
}

/**
 * The list with switches (#225, design option A): the global notice, the confirmation line, the source groups with a switch on every row,
 * the names that are off but no longer installed (Remove from list), and chela's built-in skills (always on). A name opens its details.
 */
function Switched({ sw, closed, setClosed, open, imported }: { imported: Imported | null; sw: Switches; closed: ReadonlySet<string>; setClosed: (update: (now: ReadonlySet<string>) => ReadonlySet<string>) => void; open: (name: string) => void }) {
  const { t } = useTranslation();
  const { listing } = sw;
  const flip = (key: string) => setClosed((now) => { const next = new Set(now); if (!next.delete(key)) next.add(key); return next; });
  const groups = GROUPS.map((source) => ({ source, rows: listing.skills.filter((item) => item.source === source) })).filter((g) => g.rows.length > 0);
  return (
    <div data-skill-switches>
      <h2 className={`${SECTION} outline-none`} tabIndex={-1} data-skill-switches-heading>{t("skills.title")}</h2>
      <Notice tone="info" icon="info" title={t("skills.sw.global_title")} className="mb-3">{t("skills.sw.global_note")}</Notice>
      <SkillStatus sw={sw} />
      {groups.map(({ source, rows }) => (
        <Disclosure key={source} className="mb-3" label={t(`skills.group_${source}`)} count={rows.length} open={!closed.has(source)} onToggle={() => flip(source)}>
          <Card as="ul" variant="list" size="sm">
            {rows.map((row) => <SwitchRow key={row.name} name={row.name} enabled={row.enabled} sw={sw} onOpen={() => open(row.name)}
              imported={row.source === "project_skills" && imported?.name === row.name ? imported : undefined} />)}
          </Card>
        </Disclosure>
      ))}
      {listing.unknown.length > 0 && (
        <Disclosure className="mb-3" label={t("skills.sw.g_unknown")} count={listing.unknown.length} open={sw.unknownOpen} onToggle={() => sw.setUnknownOpen(!sw.unknownOpen)}>
          <p className="mb-2 ms-2 text-13 text-muted">{t("skills.sw.unknown_help")}</p>
          <Card as="ul" variant="list" size="sm">{listing.unknown.map((name) => <UnknownRow key={name} name={name} sw={sw} />)}</Card>
        </Disclosure>
      )}
      {listing.builtins.length > 0 && (
        <Disclosure className="mb-3" label={t("skills.sw.g_builtin")} count={listing.builtins.length} open={!closed.has("builtin")} onToggle={() => flip("builtin")}>
          <Card as="ul" variant="list" size="sm">{listing.builtins.map((b) => <BuiltinRow key={b.name} name={b.name} />)}</Card>
          <p className={NOTE}>{t("skills.sw.builtin_why")}</p>
        </Disclosure>
      )}
      {listing.hidden > 0 && <p className={NOTE}>{t("skills.sw.hidden", { count: listing.hidden })}</p>}
      {listing.truncated && <p className={NOTE}>{t("skills.sw.truncated")}</p>}
    </div>
  );
}
