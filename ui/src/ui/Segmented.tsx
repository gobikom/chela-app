import { useRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from "react";

export type SegmentedOption<V extends string> = {
  value: V;
  label: ReactNode;
  /** Accessible name when the visible label is a short glyph (S / M / L). */
  ariaLabel?: string;
  /** Language of the label when it differs from the page (language endonyms). */
  lang?: string;
};

type Common<V extends string> = Omit<HTMLAttributes<HTMLDivElement>, "onChange" | "role"> & {
  options: readonly SegmentedOption<V>[];
  value: V;
  onChange: (value: V) => void;
  /** Fixed square-ish h-8 w-9 segments (S / M / L). */
  fixed?: boolean;
  /** Block-level track (flex, wraps) instead of inline-flex. */
  fill?: boolean;
};
export type SegmentedProps<V extends string> =
  | (Common<V> & { kind: "radio"; name: string })
  | (Common<V> & { kind: "toggle" });

const track = "gap-0.5 rounded-xl bg-seg p-0.5";
// `seg-option` is the forced-colors hook (index.css): selected segment keeps a Highlight border when the pill fill is dropped.
const base = "seg-option cursor-pointer whitespace-nowrap rounded-md border border-transparent text-12.5";
const size = (fixed: boolean | undefined) => (fixed ? "grid h-8 w-9 place-items-center" : "flex min-h-[32px] items-center px-3");
// D4 B: an inset 2px ring, no outside gap. Unselected = ring colour on the track; selected = the pill's own ink on the pill.
const selectedLook = "bg-seg-pill font-semibold text-seg-pill-fg shadow-pill-edge";
const idleLook = "font-medium text-muted hover:text-fg";

/** Reserves the bold width so selecting a segment never shifts its neighbours (.page-tab-label). */
function Label({ children }: { children: ReactNode }) {
  const text = typeof children === "string" ? children : undefined;
  return <span className="page-tab-label block" data-label={text}>{children}</span>;
}

/**
 * The one segmented control. `radio` = a native radiogroup (arrow keys come from the browser); `toggle` = buttons with aria-pressed
 * where arrows / Home / End move to and select the neighbour (Tab still reaches each button).
 */
export function Segmented<V extends string>(props: SegmentedProps<V>) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const { kind, options, value, onChange, fixed, fill, className = "", ...rest } = props;
  const frame = `${fill ? "flex flex-wrap" : "inline-flex"} ${track} ${className}`;

  if (kind === "radio") {
    const { name, ...group } = rest as typeof rest & { name: string };
    return (
      <div role="radiogroup" className={frame} {...group}>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <label key={o.value} lang={o.lang}
              className={`${base} ${size(fixed)} ${on ? selectedLook : idleLook} has-[input:focus-visible]:outline has-[input:focus-visible]:outline-2 has-[input:focus-visible]:-outline-offset-2 ${on ? "has-[input:focus-visible]:outline-seg-pill-fg" : "has-[input:focus-visible]:outline-ring"}`}>
              <input type="radio" name={name} value={o.value} checked={on} aria-label={o.ariaLabel} onChange={() => onChange(o.value)} className="sr-only" />
              {fixed ? <span aria-hidden="true">{o.label}</span> : <Label>{o.label}</Label>}
            </label>
          );
        })}
      </div>
    );
  }

  const group = rest;
  const onKey = (event: KeyboardEvent, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = options.length - 1;
    const next = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last }[event.key];
    const target = next === undefined ? undefined : options[next];
    if (next === undefined || !target) return;
    event.preventDefault();
    onChange(target.value);
    buttons.current[next]?.focus();
  };
  return (
    <div role="group" className={frame} {...group}>
      {options.map((o, index) => {
        const on = o.value === value;
        return (
          <button key={o.value} ref={(el) => { buttons.current[index] = el; }} type="button" aria-pressed={on} aria-label={o.ariaLabel} lang={o.lang}
            onClick={() => onChange(o.value)} onKeyDown={(event) => onKey(event, index)}
            className={`${base} ${size(fixed)} ${on ? selectedLook : idleLook} focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 ${on ? "focus-visible:outline-seg-pill-fg" : "focus-visible:outline-ring"}`}>
            {fixed ? <span aria-hidden="true">{o.label}</span> : <Label>{o.label}</Label>}
          </button>
        );
      })}
    </div>
  );
}
