import { useLayoutEffect, useRef, useState, type HTMLAttributes } from "react";

/**
 * A scroll area that shows a bottom fade while more content is below (#421), so a cut-off list is never silent. The fade is
 * decorative (aria-hidden, no pointer events), uses the surface colour only (no new colour), and is dropped in forced colours,
 * where the divider and the scrollbar stay the cue. `scroll-pb-6` keeps a focused row clear of the fade. The scroller itself
 * has no tab stop: the rows inside are focusable.
 */
export function ScrollFade({ className = "", children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const check = () => {
    const el = box.current;
    setMore(!!el && el.scrollHeight - el.clientHeight - el.scrollTop > 2);
  };
  useLayoutEffect(() => {
    check();
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // Content growth, a text-size change and a window resize all change whether something is below.
    const watch = new ResizeObserver(check);
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    return () => watch.disconnect();
  }, []);
  return (
    <div ref={box} onScroll={check} className={`flex min-h-0 flex-col overflow-auto scroll-pb-6 ${className}`} {...rest}>
      {children}
      <div aria-hidden="true" data-scroll-fade="" hidden={!more}
        className="pointer-events-none sticky bottom-0 -mt-5 h-5 shrink-0 bg-gradient-to-b from-transparent to-raised forced-colors:hidden" />
    </div>
  );
}
