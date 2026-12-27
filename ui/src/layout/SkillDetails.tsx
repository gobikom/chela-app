import { useEffect, useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { SkillDetail } from "../bridge/store";
import type { SkillSource } from "../protocol";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { NOTE, SECTION } from "./screen";
import { SkillError, SkillStatus, type Switches } from "./skill-switches";
import { Switch } from "../ui/Switch";
import { Notice } from "../ui/Notice";

/**
 * One skill's details, in the panel (D2): its name, where it comes from (fixed text per source), and the description chela's
 * own skill file holds. The name and the description are third-party text: the name sits in `<bdi dir="ltr">`, the
 * description is a text node only (never markup), and neither is logged. Esc and Back both return to the list.
 */
export function SkillDetails({ detail, source, onBack, sw = null }: { detail: SkillDetail; source: SkillSource; onBack: () => void; /** The on/off switches (#225), when the desktop can change skills. */ sw?: Switches | null }) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  // Opening the details moves focus to the skill's name; the list gives focus back to the row on Back.
  useEffect(() => { heading.current?.focus(); }, []);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onBack();
  };
  const what = source === "other"
    ? <p className="text-sm">{t("skills.desc_other")}</p>
    : detail.status === "loading"
      ? <p className="text-sm text-muted">{t("skills.desc_loading")}</p>
      : detail.status === "ok"
        ? (
          <>
            <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{detail.description}</p>
            <p className={NOTE}>{t("skills.desc_note")}</p>
          </>
        )
        : detail.status === "none"
          ? (
            <>
              <p className="text-sm">{t("skills.desc_none")}</p>
              <p className={NOTE}>{t("skills.desc_none_hint")}</p>
            </>
          )
          : <p className="text-sm">{t("skills.desc_unavailable")}</p>;
  const row = sw?.listing.skills.find((item) => item.name === detail.name);
  const saving = sw?.saving === detail.name;
  const error = sw?.errors[detail.name];
  return (
    // Keys bubble from any control inside; `role="region"` names the view for assistive tech.
    <section aria-label={t("skills.detail_label")} onKeyDown={onKeyDown}>
      <Button variant="ghost" size="sm" onClick={onBack} className="-ms-2 mb-3">
        <span aria-hidden="true" className="inline-flex rotate-180"><Icon name="chevron" size={14} /></span>
        {t("skills.back")}
      </Button>
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <h2 ref={heading} tabIndex={-1} className="m-0 min-w-0 text-base font-semibold outline-none">
          <bdi dir="ltr" className="break-all font-mono">{detail.name}</bdi>
        </h2>
        <Badge>{t(`skills.source_${source}`)}</Badge>
      </div>
      {sw && row && (
        <div className="mt-4 flex flex-col gap-2" data-skill-switches>
          <Notice tone="info" icon="info" title={t("skills.sw.global_title")}>{t("skills.sw.global_note")}</Notice>
          <SkillStatus sw={sw} />
          <Switch checked={row.enabled} data-switch={row.name} aria-disabled={sw.saving !== null || undefined} aria-busy={saving || undefined}
            label={t("skills.sw.use_label")} description={saving ? t("skills.sw.saving") : t(row.enabled ? "skills.sw.use_on" : "skills.sw.use_off")}
            onChange={(next) => { if (sw.saving === null) sw.toggle(row.name, next); }} />
          {error && <SkillError name={row.name} error={error} sw={sw} />}
        </div>
      )}
      <h3 className={SECTION}>{t("skills.what_title")}</h3>
      {/* Always mounted, so a screen reader announces the description (or the empty / error line) when it replaces "Reading...". */}
      <div role="status" aria-live="polite">{what}</div>
      <h3 className={SECTION}>{t("skills.where_title")}</h3>
      <p className="text-sm">{t(`skills.where_${source}`)}</p>
      <h3 className={SECTION}>{t("skills.use_title")}</h3>
      <p className="text-sm">{t("skills.use")}</p>
      <h3 className={SECTION}>{t("skills.change_title")}</h3>
      <p className="text-sm">{t("skills.change")}</p>
    </section>
  );
}
