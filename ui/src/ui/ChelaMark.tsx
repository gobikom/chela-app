// Brand mark: the claw "C", with no tile in the app (the tile is only for the app icon and favicons). Geometry mirrors docs/brand/chela-glyph.svg (brand.test.ts enforces it).
// Colours come from the --mark-* theme tokens; no inline style (the bridge CSP blocks it).
const OUTER = "M92 36 C70 30 40 40 36 64 C40 88 70 98 92 92";
const FINGER = "M58 72 C58 60 68 53 82 53";

// `pinch` is for the author-line mark of a working turn only (#481: the one chela mark during a turn); the motion lives in index.css (no inline style: CSP).
export function ChelaMark({ size, className, pinch = false }: { size: number; className?: string; pinch?: boolean }) {
  const svgClass = ["shrink-0", pinch && "chela-pinch", className].filter(Boolean).join(" ");
  const fingerClass = ["stroke-mark-ink", size > 16 && "chela-mark-finger", pinch && "chela-pinch-finger"].filter(Boolean).join(" ");
  return (
    <svg
      data-chela-mark
      viewBox="0 0 128 128"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      className={svgClass}
    >
      <path d={OUTER} fill="none" strokeWidth="13" strokeLinecap="round" className="stroke-mark-ink" />
      {/* At 16px and below the quiet finger would vanish, so it is drawn at full colour. */}
      <path d={FINGER} fill="none" strokeWidth="9" strokeLinecap="round"
        className={fingerClass} />
    </svg>
  );
}
