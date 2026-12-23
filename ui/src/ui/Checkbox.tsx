import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import { Icon } from "./icons";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "onChange" | "checked" | "children"> & {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Visible name. Clicking it toggles. Without it, pass `aria-label` or `aria-labelledby`. */
  label?: ReactNode;
  /** Muted line under the label, linked with aria-describedby. */
  description?: ReactNode;
};

// The input itself is the painted 20px box (`appearance-none`), so native semantics stay: role, Space, label click, form reset.
// `checkbox-input` / `checkbox-tick` are the forced-colors hooks (index.css). Focus (DESIGN "no gap", bordered control): the border turns `ring`
// and a 1px edge sits outside it, like Field; forced-colors keeps a transparent outline the OS repaints.
const box =
  "peer m-0 h-5 w-5 shrink-0 cursor-pointer appearance-none rounded-sm border border-control bg-ctl " +
  "checked:border-switch-on checked:bg-switch-on " +
  "focus-visible:border-ring focus-visible:shadow-focus-edge focus-visible:outline-transparent forced-colors:focus-visible:outline-[Highlight] focus-visible:outline-offset-0 " +
  "disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50";
const tick = "checkbox-tick pointer-events-none absolute inset-0 hidden place-items-center text-switch-on-thumb peer-checked:grid";

/**
 * The one checkbox: a choice that waits for a button (pick chats, then Import). A setting that applies at once is a `Switch`.
 * `aria-disabled="true"` keeps it focusable and announced but blocks the change. `className` is layout only.
 */
export function Checkbox({ checked, onChange, label, description, className = "", id, disabled, onClick, ...rest }: Props) {
  const auto = useId();
  const own = id ?? auto;
  const descId = `${own}-desc`;
  const nameId = `${own}-label`;
  const describedBy = [rest["aria-describedby"], description ? descId : undefined].filter(Boolean).join(" ") || undefined;
  const inert = disabled || rest["aria-disabled"] === true || rest["aria-disabled"] === "true";
  return (
    <label className={`flex items-start gap-3 ${inert ? "cursor-not-allowed" : "cursor-pointer"} ${className}`}>
      <span className="relative grid h-5 w-5 shrink-0 place-items-center">
        <input {...rest} id={own} type="checkbox" checked={checked} disabled={disabled} aria-describedby={describedBy}
          aria-labelledby={rest["aria-labelledby"] ?? (label !== undefined && !rest["aria-label"] ? nameId : undefined)}
          onClick={(event) => { if (!inert) onClick?.(event); }}
          // aria-disabled is not native: the change is dropped here, and React puts the controlled `checked` back on the DOM node.
          onChange={(event) => { if (!inert) onChange(event.target.checked); }}
          className={`checkbox-input ${box}`} />
        <span aria-hidden="true" className={tick}><Icon name="check" size={14} strokeWidth={3} /></span>
      </span>
      {label !== undefined && (
        <span className="flex min-w-0 flex-col">
          <span id={nameId} className={`text-sm ${inert ? "text-muted" : "text-fg"}`}>{label}</span>
          {description && <span id={descId} className="text-13 text-muted">{description}</span>}
        </span>
      )}
    </label>
  );
}
