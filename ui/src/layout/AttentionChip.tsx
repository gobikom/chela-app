import type { TFunction } from "i18next";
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

/** The visible, non-colour cue for a marked tab. The tab's accessible name carries the same text. */
export function AttentionChip({ attention }: { attention: Attention }) {
  const { t } = useTranslation();
  return (
    <span className={`rounded-full border px-1.5 text-xs ${CHIP[attention]}`}>{t(`attention.${attention}`)}</span>
  );
}

/** Tab accessible name; contains the visible chip text (WCAG 2.5.3). Undefined with no attention: the name stays "Task N". */
export function tabName(t: TFunction, number: number, attention: Attention | null) {
  return attention ? t("tabs.named_attention", { number, state: t(`attention.${attention}`) }) : undefined;
}
