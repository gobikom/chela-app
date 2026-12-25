import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ScrollFade } from "./ScrollFade";

afterEach(cleanup);

const measure = (el: HTMLElement, sizes: { scrollHeight: number; clientHeight: number; scrollTop: number }) => {
  for (const [key, value] of Object.entries(sizes)) Object.defineProperty(el, key, { configurable: true, value });
};
const setup = () => {
  render(<ScrollFade data-testid="s"><p>row</p></ScrollFade>);
  return { scroller: screen.getByTestId("s"), fade: () => document.querySelector<HTMLElement>("[data-scroll-fade]")! };
};

it("#421: the fade shows while more is below and hides at the end", () => {
  const { scroller, fade } = setup();
  measure(scroller, { scrollHeight: 300, clientHeight: 100, scrollTop: 0 });
  fireEvent.scroll(scroller);
  expect(fade()).not.toHaveAttribute("hidden");
  measure(scroller, { scrollHeight: 300, clientHeight: 100, scrollTop: 100 });
  fireEvent.scroll(scroller);
  expect(fade()).not.toHaveAttribute("hidden");
  measure(scroller, { scrollHeight: 300, clientHeight: 100, scrollTop: 200 });
  fireEvent.scroll(scroller);
  expect(fade()).toHaveAttribute("hidden");
});

it("#421: content that fits shows no fade", () => {
  const { scroller, fade } = setup();
  measure(scroller, { scrollHeight: 100, clientHeight: 100, scrollTop: 0 });
  fireEvent.scroll(scroller);
  expect(fade()).toHaveAttribute("hidden");
});

it("#421: the fade is decorative and the scroller is not a tab stop", () => {
  const { scroller, fade } = setup();
  expect(fade()).toHaveAttribute("aria-hidden", "true");
  expect(scroller).not.toHaveAttribute("tabindex");
});

it("#421: content growing below without a viewport resize updates the fade (the content wrapper is observed too)", () => {
  const seen: { targets: Element[]; notify: () => void }[] = [];
  vi.stubGlobal("ResizeObserver", class {
    targets: Element[] = [];
    constructor(private notify: () => void) { seen.push({ targets: this.targets, notify: () => this.notify() }); }
    observe(target: Element) { this.targets.push(target); }
    unobserve() {}
    disconnect() {}
  });
  const { scroller, fade } = setup();
  const observed = seen[0]!;
  expect(observed.targets).toContain(scroller);
  const wrapper = observed.targets.find((el) => el !== scroller)!;
  expect(wrapper).toBeDefined();
  expect(scroller.contains(wrapper)).toBe(true);
  expect(wrapper).toHaveTextContent("row");
  measure(scroller, { scrollHeight: 100, clientHeight: 100, scrollTop: 0 });
  act(() => observed.notify());
  expect(fade()).toHaveAttribute("hidden");
  // An inline error appears below: the viewport keeps its height, only the content grows.
  measure(scroller, { scrollHeight: 160, clientHeight: 100, scrollTop: 0 });
  act(() => observed.notify());
  expect(fade()).not.toHaveAttribute("hidden");
  vi.unstubAllGlobals();
});

it("#527: the fade ends on the raised surface by default and on the page surface with to=\"bg\"; scrollRef is the scroller", () => {
  const ref = { current: null as HTMLDivElement | null };
  const { rerender } = render(<ScrollFade data-testid="s"><p>row</p></ScrollFade>);
  expect(document.querySelector("[data-scroll-fade]")!.className).toContain("to-raised");
  rerender(<ScrollFade data-testid="s" to="bg" scrollRef={ref}><p>row</p></ScrollFade>);
  expect(document.querySelector("[data-scroll-fade]")!.className).toContain("to-bg");
  expect(ref.current).toBe(screen.getByTestId("s"));
});
