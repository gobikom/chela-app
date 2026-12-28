/**
 * A thin bar for "n of m": `accent` fill on a `ctl-h` track. `label` names it; `valueText` is what a screen reader says for the
 * value (the words shown beside the bar). No transition. `className` is layout only.
 */
export function Progress({ value, max, label, valueText, className = "" }: { value: number; max: number; label: string; valueText?: string; className?: string }) {
  const at = Math.max(0, Math.min(value, max));
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={at} aria-valuetext={valueText}
      className={`h-1.5 w-full overflow-hidden rounded-full border border-transparent bg-ctl-h forced-colors:border-[CanvasText] ${className}`}>
      <div className="h-full bg-accent forced-colors:bg-[Highlight]" style={{ width: `${max > 0 ? (at / max) * 100 : 0}%` }} />
    </div>
  );
}
