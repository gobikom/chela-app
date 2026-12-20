import type { SelectHTMLAttributes } from "react";
import { fieldFrame } from "./Field";

/**
 * The one native select: the 36px field frame (no-gap ring focus, warn border when aria-invalid), custom chevron. The chevron is an element, not a background image,
 * so axe can still decide the text contrast of the select.
 */
export function Select({ wrapperClassName = "", className = "", children, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & { wrapperClassName?: string }) {
  return (
    <span className={`relative inline-flex max-w-full ${wrapperClassName}`}>
      <select className={`${fieldFrame("md")} w-full appearance-none py-0 ps-3 pe-[30px] hover:bg-ctl-h ${className}`} {...rest}>{children}</select>
      <span aria-hidden="true" className="pointer-events-none absolute right-3.5 top-1/2 size-1.5 -translate-y-[70%] rotate-45 border-b-[1.5px] border-r-[1.5px] border-muted" />
    </span>
  );
}
