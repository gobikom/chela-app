import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { usePreferences } from "./preferences";
import { SAFETY_CHOICES, useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";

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
  return <p data-safety-boundary className="mt-3 rounded-xl bg-card px-3.5 py-2.5 text-13 text-text2">{t(BOUNDARY[level])}</p>;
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
export function SafetyChoiceSection() {
  const { t } = useTranslation();
  const mode = useSafetyMode();
  const { preset, setPreset } = useSafetyChoice();
  const preferences = usePreferences();
  if (mode === "fixed") return <Fixed />;
  if (mode === "unavailable") return <p className={NOTE}>{t("safety.unavailable")}</p>;
  return (
    <>
      <div role="radiogroup" aria-label={t("settings.safety")} className="flex flex-col gap-2">
        {SAFETY_CHOICES.map((choice) => {
          const ids = { title: `safety-${choice}-title`, desc: `safety-${choice}-desc` };
          return (
            <label
              key={choice}
              className="flex cursor-pointer items-start gap-3 min-h-[62px] rounded-xl border border-card-line bg-card px-3.5 py-3 text-sm motion-safe:transition-[border-color] hover:border-line-subtle has-[:checked]:border-ring has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring"
            >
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
                    <span className="rounded-full bg-accent/[.12] px-[9px] py-0.5 text-xs font-semibold text-accent-t">{t("safety.recommended")}</span>
                  )}
                </span>
                <span id={ids.desc} className="block text-muted">{t(KEYS[choice].desc)}</span>
              </span>
            </label>
          );
        })}
      </div>
      <p className={NOTE}>{t("settings.safety_hint")}</p>
      <Boundary level={preset} />
    </>
  );
}
