import { useId, type ButtonHTMLAttributes, type ReactNode } from "react";

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "role" | "aria-checked" | "children"> & {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Visible name. Clicking it toggles. Without it, pass `aria-label` or `aria-labelledby`. */
  label?: ReactNode;
  /** Muted line under the label, linked with aria-describedby. */
  description?: ReactNode;
  /** md 44x24 (a setting), sm 36x20 (an inline filter). */
  size?: "md" | "sm";
};

// The button is the hit box (md 44x44, sm 36x32, transparent); the track inside it is centred and carries the paint. `switch-track` is the
// forced-colors hook (index.css). Focus: a 2px outline. Off: INSIDE the track, no gap, in `fg` (a ring inset is
// 1.48:1 on light). On: `--switch-on` is the ring colour and an inset line in the thumb's ink is lost against a dark surface,
// so the ring is drawn OUTSIDE with a 2px gap, where it is at least 3:1 on every surface.
const box =
  "group grid shrink-0 cursor-pointer place-items-center bg-transparent p-0 focus-visible:outline-0 disabled:cursor-not-allowed disabled:opacity-50";
const hit = { md: "h-11 w-11", sm: "h-8 w-9" };
const track =
  "switch-track relative block rounded-full border border-transparent bg-switch-off " +
  "after:absolute after:left-0.5 after:top-0.5 after:rounded-full after:bg-white after:content-[''] " +
  "group-aria-checked:border-switch-on group-aria-checked:bg-switch-on group-aria-checked:after:bg-switch-on-thumb " +
  "group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:-outline-offset-2 group-focus-visible:outline-fg group-aria-checked:group-focus-visible:outline-offset-2 group-aria-checked:group-focus-visible:outline-ring";
const sizes = {
  md: "h-6 w-11 after:h-[18px] after:w-[18px] group-aria-checked:after:translate-x-5",
  sm: "h-5 w-9 after:h-3.5 after:w-3.5 group-aria-checked:after:translate-x-4",
};
// With a label beside it, the oversized hit box is pulled back so the track lines up with the first line of text.
const pull = { md: "-my-2.5", sm: "-my-1.5" };

/** The one on/off switch. A setting that applies at once; a choice that waits for a Save button is a checkbox. `className` is layout only. */
export function Switch({ checked, onChange, label, description, size = "md", className = "", id, disabled, ...rest }: Props) {
  const auto = useId();
  const own = id ?? auto;
  const descId = `${own}-desc`;
  const describedBy = [rest["aria-describedby"], description ? descId : undefined].filter(Boolean).join(" ") || undefined;
  const labelled = label !== undefined;
  const button = (
    <button {...rest} id={own} type="button" role="switch" aria-checked={checked} aria-describedby={describedBy} disabled={disabled}
      onClick={() => onChange(!checked)} className={`${box} ${hit[size]} ${labelled ? pull[size] : className}`}>
      <span aria-hidden="true" className={`${track} ${sizes[size]}`} />
    </button>
  );
  if (!labelled) return button;
  return (
    <div className={`flex items-start gap-3 ${className}`}>
      {button}
      <span className="flex min-w-0 flex-col">
        <label htmlFor={own} className={`text-sm ${disabled ? "cursor-not-allowed text-muted" : "cursor-pointer text-fg"}`}>{label}</label>
        {description && <span id={descId} className="text-13 text-muted">{description}</span>}
      </span>
    </div>
  );
}
