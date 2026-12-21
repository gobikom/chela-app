import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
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
