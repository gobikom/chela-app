import { forwardRef, type HTMLAttributes } from "react";

type BadgeTone = "neutral" | "accent" | "warn" | "caution" | "bad" | "ok" | "inert";

// One pill recipe (mockup v6 `.chip`): 12px semibold, px 9, rounded-full. The tints keep their own alphas (.12, and .14 for bad)
// so a badge never changes colour; every label is a tone colour that passes 4.5:1 on its tint (contrast.test.ts).
// `className` is for layout only (margin, shrink). No transition: a theme switch repaints in the same frame.
const PILL = "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-[9px] py-0.5 text-xs font-semibold leading-normal";
const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: "bg-ctl-h text-text2",
  accent: "bg-accent/[.12] text-accent-t",
  warn: "bg-warn/[.12] text-warn",
  // A warning that stays on screen for as long as something is true (a task with no limits): the warn pill with an edge.
  caution: "border border-warn/40 bg-warn/[.12] text-warn",
  bad: "bg-bad/[.14] text-bad",
  ok: "bg-ok/[.12] text-ok",
  // A pill on a row that cannot be acted on (an imported chat): the neutral fill with the `dim` label (4.5:1 or more on it, both themes).
  inert: "bg-ctl-h text-dim",
};

/** The class list of a Badge, for a pill that owns its element. */
export function badgeClasses({ tone = "neutral", className = "" }: { tone?: BadgeTone; className?: string } = {}): string {
  return `${PILL} ${BADGE_TONES[tone]} ${className}`;
}

export const Badge = forwardRef<HTMLSpanElement, HTMLAttributes<HTMLSpanElement> & { tone?: BadgeTone }>(function Badge(
  { tone = "neutral", className = "", ...rest },
  ref,
) {
  return <span ref={ref} className={badgeClasses({ tone, className })} {...rest} />;
});
