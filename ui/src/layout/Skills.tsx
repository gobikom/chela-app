import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import { NameList } from "./NameList";
import { NOTE, SECTION } from "./screen";
import { Badge } from "../ui/Badge";
import { FOCUS_INSET } from "../ui/Button";
import { Card } from "../ui/Card";
import { Icon } from "../ui/icons";
import type { SkillSource } from "../protocol";
import { SkillDetails } from "./SkillDetails";

/**
 * Rule #21: skill names are user or third-party text. chela sends them in `process_start` (#222); the bridge and the
 * UI check each name against `^[a-z0-9][a-z0-9:_-]{0,63}$`, and the owner approved showing them. They are never logged.
 * Tests can still turn them off through the `showNames` prop.
 */
export const SHOW_SKILL_NAMES = true;

/** The groups, in the order shown (mockup G-A): chela's own `source` values, nothing guessed. */
const GROUPS: readonly SkillSource[] = ["project_skills", "project_commands", "other"];

/** One collapsible group: a disclosure button with the group's name and a count, then its skills as buttons. */
function Group({ source, names, open, onToggle, onOpen }: {
  source: SkillSource; names: string[]; open: boolean; onToggle: () => void; onOpen: (name: string) => void;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  return (
    <section className="mb-3">
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}
        className={`mb-1.5 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-13 font-semibold text-text2 hover:bg-ctl-h hover:text-fg ${FOCUS_INSET}`}>
        <span aria-hidden="true" className={`inline-flex shrink-0 ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={14} /></span>
        <span className="min-w-0 flex-1">{t(`skills.group_${source}`)}</span>
        <Badge>{names.length}</Badge>
      </button>
      <div id={bodyId} hidden={!open}>
        {open && <NameList rows={names.map((name) => ({ key: name, name, onOpen: () => onOpen(name) }))} />}
      </div>
    </section>
  );
}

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
  const [closed, setClosed] = useState<ReadonlySet<SkillSource>>(new Set<SkillSource>(["other"]));
  const root = useRef<HTMLDivElement>(null);
  // The row to give focus back to when the details close (Back or Esc).
  const returnTo = useRef<string | null>(null);
  const detailOpen = showNames && skill !== null;
  useEffect(() => {
    if (detailOpen || returnTo.current === null) return;
    const name = returnTo.current;
    returnTo.current = null;
    const row = [...(root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find((el) => el.dataset.row === name);
    row?.focus();
  }, [detailOpen]);
  const sourceOf = (name: string): SkillSource => list?.items.find((item) => item.name === name)?.source ?? "other";
  const open = (name: string) => {
    returnTo.current = name;
    store?.getState().skillAsk(name, sourceOf(name) !== "other");
  };
  const back = () => store?.getState().skillClose();
  if (detailOpen) return <div ref={root}><SkillDetails detail={skill} source={sourceOf(skill.name)} onBack={back} /></div>;
  const groups = GROUPS.map((source) => ({ source, names: list?.items.filter((item) => item.source === source).map((item) => item.name) ?? [] })).filter((g) => g.names.length > 0);
  return (
    <div ref={root}>
      <p className="text-13 text-muted">{t("skills.intro")}</p>
      <h2 className={SECTION}>{t("skills.this_task")}</h2>
      <Card size="sm">
        <p className="font-semibold">
          {count === null ? t("skills.unknown") : count === 0 ? t("skills.count_zero") : t("skills.count", { count })}
        </p>
        {info?.provider === "claude_code" && <p className="text-muted">{t("skills.agent_model")}</p>}
      </Card>
      {showNames && (
        <>
          <h2 className={SECTION}>{t("skills.names_title")}</h2>
          {list ? (
            <>
              {groups.map(({ source, names }) => (
                <Group key={source} source={source} names={names} open={!closed.has(source)} onOpen={open}
                  onToggle={() => setClosed((now) => { const next = new Set(now); if (!next.delete(source)) next.add(source); return next; })} />
              ))}
              {list.hidden > 0 && <p className={NOTE}>{t("skills.hidden", { count: list.hidden })}</p>}
            </>
          ) : (
            <p className="text-sm">{t("skills.names_unavailable")}</p>
          )}
        </>
      )}
      <h2 className={SECTION}>{t("skills.add_title")}</h2>
      <p className="text-sm">{t("skills.add")}</p>
      <h2 className={SECTION}>{t("skills.use_title")}</h2>
      <p className="text-sm">{t("skills.use")}</p>
      <p className={NOTE}>{t("skills.builtin")}</p>
      {!showNames && <p className={NOTE}>{t("skills.names_hidden")}</p>}
    </div>
  );
}
