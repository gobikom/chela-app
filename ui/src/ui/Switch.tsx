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

// The track is the button itself (role=switch, aria-checked); the thumb is its ::after and the 44px hit area its ::before. `switch-track` is the
// forced-colors hook (index.css). Focus (mockup #375 option A): a 2px outline INSIDE the track, no gap. `--switch-on` is the ring colour, so the
// ring would vanish on the on track: the off track uses `fg` (a ring inset is 1.48:1 on light), the on track the thumb's ink.
const track =
  "switch-track relative inline-block shrink-0 cursor-pointer rounded-full border border-transparent bg-switch-off p-0 " +
  "before:absolute before:-inset-y-2.5 before:inset-x-0 before:content-[''] " +
  "after:absolute after:left-0.5 after:top-0.5 after:rounded-full after:bg-white after:content-[''] " +
  "aria-checked:border-switch-on aria-checked:bg-switch-on aria-checked:after:bg-switch-on-thumb " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fg aria-checked:focus-visible:outline-switch-on-thumb " +
  "disabled:cursor-not-allowed disabled:opacity-50";
const sizes = {
  md: "h-6 w-11 after:h-[18px] after:w-[18px] aria-checked:after:translate-x-5",
  sm: "h-5 w-9 after:h-3.5 after:w-3.5 aria-checked:after:translate-x-4",
};

/** The one on/off switch. A setting that applies at once; a choice that waits for a Save button is a checkbox. `className` is layout only. */
export function Switch({ checked, onChange, label, description, size = "md", className = "", id, disabled, ...rest }: Props) {
  const auto = useId();
  const own = id ?? auto;
  const descId = `${own}-desc`;
  const describedBy = [rest["aria-describedby"], description ? descId : undefined].filter(Boolean).join(" ") || undefined;
  const button = (
    <button {...rest} id={own} type="button" role="switch" aria-checked={checked} aria-describedby={describedBy} disabled={disabled}
      onClick={() => onChange(!checked)} className={`${track} ${sizes[size]} ${label === undefined ? className : ""}`} />
  );
  if (label === undefined) return button;
  return (
    <div className={`flex items-start gap-3 ${className}`}>
      <span className="grid min-h-6 place-items-center">{button}</span>
      <span className="flex min-w-0 flex-col">
        <label htmlFor={own} className={`text-sm ${disabled ? "cursor-not-allowed text-muted" : "cursor-pointer text-fg"}`}>{label}</label>
        {description && <span id={descId} className="text-13 text-muted">{description}</span>}
      </span>
    </div>
  );
}
