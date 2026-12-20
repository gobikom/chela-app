import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import "../i18n";
import { NotSentCard } from "./NotSent";

// #375 PR5: the Notice primitive must not move Dismiss in the tab order. Dismiss sits top right, so it is the first stop.
it.each([true, false])("tabs Dismiss, then Copy, then Put in message box (written=%s)", async (written) => {
  render(<NotSentCard id="n" text="hello" written={written} boxEmpty onPut={vi.fn()} onDismiss={vi.fn()} />);
  const user = userEvent.setup();
  const order: string[] = [];
  for (let i = 0; i < 3; i++) { await user.tab(); order.push(document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? ""); }
  expect(order).toEqual([expect.stringMatching(/Dismiss/), "Copy", "Put in message box"]);
});
it("does not nest a block element inside a span", () => {
  const { container } = render(<NotSentCard id="n" text="hello" written={false} boxEmpty onPut={vi.fn()} onDismiss={vi.fn()} />);
  expect(container.querySelector("span p, span div, span section")).toBeNull();
  expect(screen.getByRole("heading", { name: "Message not sent" })).toBeInTheDocument();
});
