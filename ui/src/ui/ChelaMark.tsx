// Brand mark: the claw "C" on a tile. Geometry mirrors docs/brand/chela-glyph.svg (brand.test.ts enforces it).
// Colours come from the --mark-* theme tokens; no inline style (the bridge CSP blocks it).
const OUTER = "M92 36 C70 30 40 40 36 64 C40 88 70 98 92 92";
const FINGER = "M58 72 C58 60 68 53 82 53";

export function ChelaMark({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      data-chela-mark
      viewBox="0 0 128 128"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <rect width="128" height="128" rx="28" className="fill-mark-tile" />
      <path d={OUTER} fill="none" strokeWidth="13" strokeLinecap="round" className="stroke-mark-ink" />
      {/* At 16px and below the quiet finger would vanish, so it is drawn at full colour. */}
      <path d={FINGER} fill="none" strokeWidth="9" strokeLinecap="round"
        className={size > 16 ? "stroke-mark-ink chela-mark-finger" : "stroke-mark-ink"} />
    </svg>
  );
}
