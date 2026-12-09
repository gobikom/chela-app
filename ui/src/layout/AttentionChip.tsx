import { useTranslation } from "react-i18next";
import type { Attention } from "../bridge/attention";

const DOT: Record<Attention, string> = {
  approval: "bg-warn motion-safe:animate-pulse",
  problem: "bg-warn",
  reply: "bg-accent",
};
const CHIP: Record<Attention, string> = {
  approval: "border-warn/40 bg-warn/10 text-warn",
  problem: "border-warn/40 bg-warn/10 text-warn",
  reply: "border-accent/40 bg-accent/10 text-accent",
};

/** Tab dot colour: the attention colour when there is one, else the tab's own state colour. Never the only cue (see the chip). */
export const dotClass = (attention: Attention | null, fallback: string) => (attention ? DOT[attention] : fallback);

/**
 * Tab label + the visible, non-colour cue for a marked tab. The accessible name comes from the content:
 * "Task 2" + a hidden "," inside the same inline span + the chip = "Task 2, Needs your OK", so it always
 * matches what is on screen (WCAG 2.5.3; an aria-label failed axe's label-content-name-mismatch). The
 * comma sits inside the label span because browsers add a space between flex children.
 */
export function TabLabel({ text, attention }: { text: string; attention: Attention | null }) {
  const { t } = useTranslation();
  return (
    <>
      <span>
        {text}
        {attention && <span className="sr-only">{t("tabs.attention_separator")}</span>}
      </span>
      {attention && (
        <span className={`rounded-full border px-1.5 text-xs leading-5 ${CHIP[attention]}`}>{t(`attention.${attention}`)}</span>
      )}
    </>
  );
}
