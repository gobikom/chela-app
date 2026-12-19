import type { SelectHTMLAttributes } from "react";

/**
 * The one native select: 36px, rounded-md, custom chevron. The chevron is an element, not a background image,
 * so axe can still decide the text contrast of the select.
 */
export function Select({ wrapperClassName = "", className = "", children, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & { wrapperClassName?: string }) {
  return (
    <span className={`relative inline-flex max-w-full ${wrapperClassName}`}>
      <select className={`box-border h-9 w-full appearance-none rounded-md border border-control bg-ctl py-0 pl-3 pr-[30px] text-sm text-fg hover:bg-ctl-h ${className}`} {...rest}>{children}</select>
      <span aria-hidden="true" className="pointer-events-none absolute right-3.5 top-1/2 size-1.5 -translate-y-[70%] rotate-45 border-b-[1.5px] border-r-[1.5px] border-muted" />
    </span>
  );
}
