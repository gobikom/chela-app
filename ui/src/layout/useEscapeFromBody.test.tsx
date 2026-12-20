import { fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useEscapeFromBody } from "./useEscapeFromBody";

function Dialog({ onEscape }: { onEscape: () => void }) {
  useEscapeFromBody(onEscape);
  return null;
}

it("only the topmost open dialog reacts to Escape on the body", () => {
  const first = vi.fn();
  const second = vi.fn();
  const view = render(<Dialog onEscape={first} />);
  const top = render(<Dialog onEscape={second} />);
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(second).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
  top.unmount();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(first).toHaveBeenCalledTimes(1);
  view.unmount();
});
