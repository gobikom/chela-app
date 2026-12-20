import { forwardRef, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";

/**
 * One recipe for every text field (#375 PR3). Sizes: sm 32px, md 36px. `className` is layout only (width, flex, margin):
 * the frame, padding and text size come from here, and Tailwind resolves two utilities of one property by stylesheet
 * order, not class order, so a caller that adds padding would win or lose by accident.
 *
 * Focus draws no gap and no double border: the field's own border turns ring and a 1px ring edge sits right outside it
 * (the same shape as the secondary Button). The outline stays transparent so forced-colors mode repaints it, with offset 0 (the global 2px offset would leave a gap).
 * `aria-invalid="true"` turns the border warn, and a focused invalid field keeps the tone (warn border + warn edge).
 * No transition.
 */
type Size = "sm" | "md";

const FRAME =
  "box-border rounded-md border border-control bg-ctl text-fg placeholder:text-dim focus-visible:outline-transparent forced-colors:focus-visible:outline-[Highlight] focus-visible:outline-offset-0 focus-visible:border-ring focus-visible:shadow-focus-edge aria-invalid:border-warn aria-invalid:focus-visible:border-warn aria-invalid:focus-visible:shadow-focus-edge-warn disabled:cursor-not-allowed disabled:opacity-50";
const SIZES: Record<Size, string> = { sm: "min-h-8 text-13", md: "min-h-9 text-14" };
const PADS: Record<Size, string> = { sm: "px-2.5 py-1", md: "px-3 py-1.5" };
const ICON_PADS: Record<Size, string> = { sm: "ps-8 pe-2.5", md: "ps-9 pe-3" };

/** The frame without padding or width, for a control that owns its padding (Select). */
export function fieldFrame(size: Size = "md"): string {
  return `${FRAME} ${SIZES[size]}`;
}

export function fieldClasses({ size = "md", icon = false, className = "" }: { size?: Size; icon?: boolean; className?: string } = {}): string {
  return `${fieldFrame(size)} ${icon ? ICON_PADS[size] : PADS[size]} ${className}`;
}

type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & { size?: Size; icon?: boolean };

export const Field = forwardRef<HTMLInputElement, FieldProps>(function Field({ size = "md", icon = false, className = "", ...rest }, ref) {
  return <input ref={ref} className={fieldClasses({ size, icon, className })} {...rest} />;
});

type FieldAreaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & { size?: Size };

export const FieldArea = forwardRef<HTMLTextAreaElement, FieldAreaProps>(function FieldArea({ size = "md", className = "", ...rest }, ref) {
  return <textarea ref={ref} className={fieldClasses({ size, className: `resize-y ${className}` })} {...rest} />;
});

/** For a box that wraps a borderless textarea (the composer): the box border becomes the ring plus the 1px edge. */
export const FIELD_FOCUS_WITHIN =
  "focus-within:border-ring focus-within:shadow-focus-edge focus-within:outline focus-within:outline-2 focus-within:outline-transparent forced-colors:focus-within:outline-[Highlight] focus-within:outline-offset-0";
