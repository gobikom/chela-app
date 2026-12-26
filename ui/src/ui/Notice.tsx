import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";

type Tone = "warn" | "bad" | "info" | "ok";
type Shape = "card" | "strip";

// One notice recipe (the setup window's `.note`): a tinted box with a 1px tone edge, body text in `fg`, and the icon and
// the optional title in the tone colour. The body is `fg` and not the tone colour because the light-theme tone colours
// on their own tint read as brown on beige (#410); the tone colour is kept for the two small things that name the kind.
// The edge is decorative: the icon, the text and the tint carry the meaning, so it only has to show in forced-colors mode (it is a real border).
// `card` is a boxed notice; `strip` is full width under the header with only a bottom edge. `className` is for layout only
// (margin, wrap): colour, padding, radius and size come from props, so no utility fights the recipe by stylesheet order.
// No transition, so a live OS theme switch repaints every colour in the same frame.
// Tone maps are whole literal strings: Tailwind's JIT cannot see `bg-${tone}`.
const TONES: Record<Tone, string> = {
  warn: "border-warn/[var(--signal-border-opacity)] bg-warn/[var(--tint)]",
  bad: "border-bad/[var(--signal-border-opacity)] bg-bad/[var(--tint)]",
  info: "border-info/[var(--signal-border-opacity)] bg-info/[var(--tint)]",
  ok: "border-ok/[var(--signal-border-opacity)] bg-ok/[var(--tint)]",
};
const INK: Record<Tone, string> = { warn: "text-warn", bad: "text-bad", info: "text-info", ok: "text-ok" };
const SHAPES: Record<Shape, string> = {
  card: "rounded-xl border px-3.5 py-2.5",
  strip: "shrink-0 border-0 border-b px-5 py-1.5",
};
const BASE = "flex items-start gap-2.5 text-start text-13 text-fg";
const ICON: Record<Tone, IconName> = { warn: "alert", bad: "alert", info: "info", ok: "check" };

/** The class list of a Notice, for a live region that owns its element (it must stay mounted) but must look exactly like one. */
export function noticeClasses({ tone = "warn", shape = "card", className = "" }: { tone?: Tone; shape?: Shape; className?: string } = {}): string {
  return `${BASE} ${SHAPES[shape]} ${TONES[tone]} ${className}`;
}

/** The tone icon. Decorative: the text carries the meaning. */
export function NoticeIcon({ tone = "warn", name }: { tone?: Tone; name?: IconName }) {
  return <span aria-hidden="true" className={`mt-0.5 shrink-0 ${INK[tone]}`}><Icon name={name ?? ICON[tone]} size={16} /></span>;
}

type NoticeProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  tone?: Tone;
  shape?: Shape;
  as?: "div" | "section" | "p";
  /** Tone colour, semibold, above the body. Pass a heading element when the notice needs one. */
  title?: ReactNode;
  /** Right-aligned slot: a dismiss IconButton or a Button. */
  action?: ReactNode;
  /** Icon name override, or `false` for none. */
  icon?: IconName | false;
};

export const Notice = forwardRef<HTMLElement, NoticeProps>(function Notice(
  { tone = "warn", shape = "card", as: Tag = "div", title, action, icon, className = "", children, ...rest },
  ref,
) {
  // Inner wrappers are <div>s (a notice may hold paragraphs, a list or a heading), except in a <p>, where they are <span>s so the notice stays valid.
  // `data-notice-body` marks the body column for tests.
  const Box = Tag === "p" ? "span" : "div";
  return (
    <Tag ref={ref as never} data-notice={tone} className={noticeClasses({ tone, shape, className })} {...rest}>
      {icon !== false && <NoticeIcon tone={tone} name={icon || undefined} />}
      <Box data-notice-body="" className="flex min-w-0 flex-1 flex-col gap-1 [overflow-wrap:anywhere]">
        {title !== undefined && <Box className={`block font-semibold ${INK[tone]}`}>{title}</Box>}
        {children}
      </Box>
      {action !== undefined && action !== false && <Box className="flex shrink-0 items-center gap-2">{action}</Box>}
    </Tag>
  );
});
