import { useCallback, useLayoutEffect, useRef, useState, type HTMLAttributes, type Ref } from "react";

/**
 * A scroll area that shows a bottom fade while more content is below (#421), so a cut-off list is never silent. The fade is
 * decorative (aria-hidden, no pointer events), uses the surface colour only (no new colour), and is dropped in forced colours,
 * where the divider and the scrollbar stay the cue. `scroll-pb-6` keeps a focused row clear of the fade. The scroller itself
 * has no tab stop of its own: when the rows inside are focusable that is enough; when they are not (the earlier messages of a chat, #527) the
 * caller adds `tabIndex` while the box overflows, and `scrollRef` gives it the scroller to measure. `to` is the surface the fade ends on:
 * `raised` (a card, the default) or `bg` (the chat page); never a new colour.
 */
export function ScrollFade({ className = "", children, to = "raised", scrollRef, ...rest }: HTMLAttributes<HTMLDivElement> & { to?: "raised" | "bg"; scrollRef?: Ref<HTMLDivElement> }) {
  const box = useRef<HTMLDivElement | null>(null);
  const setBox = useCallback((el: HTMLDivElement | null) => {
    box.current = el;
    if (typeof scrollRef === "function") scrollRef(el);
    else if (scrollRef) (scrollRef as { current: HTMLDivElement | null }).current = el;
  }, [scrollRef]);
  const content = useRef<HTMLDivElement>(null);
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
    // The viewport does not resize when content grows below it (an inline error under a field), so watch the content too.
    if (content.current) watch.observe(content.current);
    return () => watch.disconnect();
  }, []);
  return (
    <div ref={setBox} onScroll={check} className={`flex min-h-0 flex-col overflow-auto scroll-pb-6 ${className}`} {...rest}>
      <div ref={content} className="flex shrink-0 flex-col gap-px">{children}</div>
      <div aria-hidden="true" data-scroll-fade="" hidden={!more}
        className={`pointer-events-none sticky bottom-0 -mt-5 h-5 shrink-0 bg-gradient-to-b from-transparent forced-colors:hidden ${to === "bg" ? "to-bg" : "to-raised"}`} />
    </div>
  );
}
