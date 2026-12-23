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
// Disabled is drawn on the colours (the paint at 50%), never as `opacity` on the input: opacity would dim the focus edge of an aria-disabled box
// too (about 2:1 on light), and that edge must stay at full strength. A focused aria-disabled box gets the full-strength border and edge back.
const dim =
  "disabled:border-control/50 disabled:bg-ctl/50 disabled:checked:border-switch-on/50 disabled:checked:bg-switch-on/50 " +
  "aria-disabled:border-control/50 aria-disabled:bg-ctl/50 aria-disabled:checked:border-switch-on/50 aria-disabled:checked:bg-switch-on/50 " +
  "aria-disabled:focus-visible:border-ring aria-disabled:checked:focus-visible:border-ring";
const box =
  "peer m-0 h-5 w-5 shrink-0 cursor-pointer appearance-none rounded-sm border border-control bg-ctl " +
  "checked:border-switch-on checked:bg-switch-on " +
  "focus-visible:border-ring focus-visible:shadow-focus-edge focus-visible:outline-transparent forced-colors:focus-visible:outline-[Highlight] focus-visible:outline-offset-0 " +
  `disabled:cursor-not-allowed aria-disabled:cursor-not-allowed ${dim}`;
const tick = "checkbox-tick pointer-events-none absolute inset-0 hidden place-items-center text-switch-on-thumb peer-checked:grid peer-disabled:opacity-50 peer-aria-disabled:opacity-50";

/**
 * The one checkbox: a choice that waits for a button (pick chats, then Import). A setting that applies at once is a `Switch`.
 * `aria-disabled="true"` keeps it focusable and announced but blocks the change. `className` is layout only.
 */
export function Checkbox({ checked, onChange, label, description, className = "", id, disabled, onClick, onKeyDown, onKeyUp, ...rest }: Props) {
  const auto = useId();
  const own = id ?? auto;
  const descId = `${own}-desc`;
  const nameId = `${own}-label`;
  const describedBy = [rest["aria-describedby"], description ? descId : undefined].filter(Boolean).join(" ") || undefined;
  const inert = disabled || rest["aria-disabled"] === true || rest["aria-disabled"] === "true";
  // aria-disabled is not native, so the browser would still toggle: flip `checked`, run the ancestors' click handlers, fire input and change.
  // The click is cancelled in the capture phase on the label (it sees a click on the box, on the label text, and the label's own forwarded click),
  // and the box is put back first so no ancestor handler ever sees a flipped `checked`. Space is cancelled on key down and up. Tab still lands on it.
  const block = (event: { key: string; preventDefault: () => void }) => { if (inert && event.key === " ") event.preventDefault(); };
  return (
    <label className={`flex items-start gap-3 ${inert ? "cursor-not-allowed" : "cursor-pointer"} ${className}`}
      onClickCapture={(event) => {
        if (!inert) return;
        const box = event.target;
        if (box instanceof HTMLInputElement) {
          box.checked = checked;
          // Some engines (jsdom) undo a cancelled click by toggling again rather than by restoring the saved value; put the prop back after it.
          queueMicrotask(() => { box.checked = checked; });
        }
        event.preventDefault();
      }}>
      <span className="relative grid h-5 w-5 shrink-0 place-items-center">
        <input {...rest} id={own} type="checkbox" checked={checked} disabled={disabled} aria-describedby={describedBy}
          aria-labelledby={rest["aria-labelledby"] ?? (label !== undefined && !rest["aria-label"] ? nameId : undefined)}
          onClick={(event) => { if (!inert) onClick?.(event); }}
          onKeyDown={(event) => { block(event); if (!inert) onKeyDown?.(event); }}
          onKeyUp={(event) => { block(event); if (!inert) onKeyUp?.(event); }}
          onChange={(event) => { if (!inert) onChange(event.target.checked); }}
          className={`checkbox-input ${box}`} />
        <span aria-hidden="true" className={tick}><Icon name="check" size={14} strokeWidth={3} /></span>
      </span>
      {(label !== undefined || description) && (
        <span className="flex min-w-0 flex-col">
          {label !== undefined && <span id={nameId} className={`text-sm ${inert ? "text-muted" : "text-fg"}`}>{label}</span>}
          {description && <span id={descId} className="text-13 text-muted">{description}</span>}
        </span>
      )}
    </label>
  );
}
