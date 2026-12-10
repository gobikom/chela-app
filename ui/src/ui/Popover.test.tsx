import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { Popover, placePopover } from "./Popover";

const viewport = { width: 1280, height: 800 };

it("opens below an anchor near the top, with a max height that keeps it inside the viewport", () => {
  const p = placePopover({ top: 60, bottom: 90, left: 100, right: 200 }, 340, viewport);
  expect(p.up).toBe(false);
  expect(p.top).toBe(96);
  expect(p.maxHeight).toBe(800 - 90 - 8 - 6);
});

it("opens above an anchor near the bottom, and clamps the left edge into the viewport", () => {
  const p = placePopover({ top: 700, bottom: 730, left: 1200, right: 1270 }, 340, viewport);
  expect(p.up).toBe(true);
  expect(p.bottom).toBe(800 - 700 + 6);
  expect(p.maxHeight).toBe(700 - 8 - 6);
  expect(p.left).toBe(1280 - 340 - 8);
  expect(placePopover({ top: 10, bottom: 40, left: -50, right: 0 }, 340, viewport).left).toBe(8);
});

it("never reports a negative max height", () => {
  expect(placePopover({ top: 4, bottom: 796, left: 0, right: 10 }, 340, viewport).maxHeight).toBeGreaterThanOrEqual(0);
});

it("renders a labelled dialog in a portal; Escape closes it and returns focus to the anchor", async () => {
  const user = userEvent.setup();
  let closed = 0;
  const anchor = document.createElement("button");
  document.body.append(anchor);
  render(<Popover anchor={anchor} label="Folder" onClose={() => { closed++; }}><button type="button">inside</button></Popover>);
  expect(screen.getByRole("dialog", { name: "Folder" })).toBeInTheDocument();
  await user.keyboard("{Escape}");
  expect(closed).toBe(1);
  expect(anchor).toHaveFocus();
  await user.click(document.body);
  expect(closed).toBe(2);
  anchor.remove();
});
