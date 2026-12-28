import type { ReactNode } from "react";
import { Card } from "../ui/Card";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { usePreferences } from "./preferences";
import { SAFETY_CHOICES, useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { useSection } from "./AppShell";

const KEYS: Record<SafetyChoice, { title: string; desc: string }> = {
  "read-only": { title: "safety.read_only", desc: "safety.read_only_desc" },
  "workspace-write": { title: "safety.workspace_write", desc: "safety.workspace_write_desc" },
};

const NOTE = "mt-2 text-sm text-muted";

const BOUNDARY: Record<SafetyChoice, string> = {
  "read-only": "settings.never_outside_read_only",
  "workspace-write": "settings.never_outside",
};

/** chela's boundary for the chosen level. Only the two offered levels have one: never Full access, never an unknown level. */
function Boundary({ level }: { level: SafetyChoice }) {
  const { t } = useTranslation();
  return <Card as="p" pad="sm" data-safety-boundary size="13" tone="text2" className="mt-3">{t(BOUNDARY[level])}</Card>;
}

/** The one Safety line of the single-task page: what this task started with, read-only. */
function Fixed() {
  const { t } = useTranslation();
  const sandbox = useOwner((s) => s.taskInfo?.sandbox ?? null);
  const confined = useOwner((s) => s.taskInfo?.confined === true);
  return sandbox === null
    ? <p className={NOTE}>{t("safety.unavailable")}</p>
    : (
      <>
        <p className="text-sm">{t("newtask.safety", { level: t(`safety.short.${sandbox}`) })}</p>
        <p className={NOTE}>{t("safety.single_task")}</p>
        {confined && (sandbox === "read-only" || sandbox === "workspace-write") && <Boundary level={sandbox} />}
      </>
    );
}

/** Settings → Safety: two radio cards (mockup rail-6). The choice applies to tasks started after it. */
/**
 * `allowCard`: Settings also says where "Allow all" is (it cannot be chosen there, or in the Welcome).
 * `note`: a line about the saved levels, so it stays with them, above that card.
 */
export function SafetyChoiceSection({ allowCard = false, note }: { allowCard?: boolean; note?: ReactNode }) {
  const { t } = useTranslation();
  const mode = useSafetyMode();
  const { preset, setPreset, askForMenu } = useSafetyChoice();
  const { newTask } = useSection();
  const preferences = usePreferences();
  if (mode === "fixed") return <><Fixed />{note}</>;
  if (mode === "unavailable") return <><p className={NOTE}>{t("safety.unavailable")}</p>{note}</>;
  return (
    <>
      <div role="radiogroup" data-pref-control="sandbox" aria-label={t("settings.safety")} className="flex flex-col gap-2">
        {SAFETY_CHOICES.map((choice) => {
          const ids = { title: `safety-${choice}-title`, desc: `safety-${choice}-desc` };
          return (
            <Card as="label" variant="selectable" key={choice} size="sm" className="flex min-h-[62px] items-start gap-3">
              <input
                type="radio"
                name="safety"
                value={choice}
                checked={preset === choice}
                onChange={() => {
                  setPreset(choice);
                  preferences?.change({ sandbox: choice });
                }}
                aria-labelledby={ids.title}
                aria-describedby={ids.desc}
                className="peer sr-only"
              />
              <span aria-hidden="true" className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-ring peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-ring" />
              <span className="min-w-0">
                <span id={ids.title} className="flex flex-wrap items-center gap-2 font-semibold">
                  {t(KEYS[choice].title)}
                  {choice === "workspace-write" && " "}
                  {choice === "workspace-write" && (
                    <Badge tone="accent">{t("safety.recommended")}</Badge>
                  )}
                </span>
                <span id={ids.desc} className="block text-muted">{t(KEYS[choice].desc)}</span>
              </span>
            </Card>
          );
        })}
      </div>
      <p className={NOTE}>{t("settings.safety_hint")}</p>
      <Boundary level={preset} />
      {note}
      {/* Not a choice: "Allow all" is picked for one task, on the Safety menu, and confirmed there. */}
      {allowCard && (
        <Card variant="dashed" pad="sm" size="13" tone="fg" data-allow-all-card className="mt-3 flex items-start gap-3">
          <span className="mt-0.5 text-warn"><Icon name="alert" size={16} /></span>
          <div className="min-w-0">
            <p className="m-0 flex flex-wrap items-center gap-2 font-semibold">{t("safety.allow_all")} <Badge>{t("settings.allow_badge")}</Badge></p>
            <p className="m-0 text-muted">{t("settings.allow_desc")}</p>
            <p className="m-0 mt-1">{t("settings.allow_how")}</p>
            {newTask !== null && (
              <Button variant="secondary" size="sm" className="mt-2.5" data-allow-start disabled={newTask.reason !== null}
                onClick={() => { askForMenu(); newTask.open(); }}>{t("settings.allow_start")}</Button>
            )}
            {newTask?.reason && <p className="m-0 mt-1 text-xs text-muted">{newTask.reason}</p>}
          </div>
        </Card>
      )}
    </>
  );
}
