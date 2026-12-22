import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { NavItem } from "./NavItem";

describe("NavItem", () => {
  it("shows its label, marks the open screen and runs on click", async () => {
    const onActivate = vi.fn();
    render(<NavItem icon="list" label="Tasks" current onActivate={onActivate} />);
    const row = screen.getByRole("button", { name: "Tasks" });
    expect(row).toHaveAttribute("aria-current", "page");
    expect(row.querySelector("[data-tip]")).toBeNull(); // the words are visible: no tooltip
    await userEvent.setup().click(row);
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it("collapsed: icon only, named and with a tooltip", () => {
    render(<NavItem icon="bot" label="Bots" name="Bots, 2 unread" collapsed dot />);
    const row = screen.getByRole("button", { name: "Bots, 2 unread" });
    expect(row).not.toHaveTextContent("Bots");
    expect(row.querySelector("[data-tip]")).toHaveAttribute("data-label", "Bots, 2 unread");
    expect(row.querySelector("[data-dot]")).toHaveAttribute("aria-hidden", "true");
  });

  it("draws a count with CSS, not DOM text, and hides the key hint from the name", () => {
    render(<>
      <NavItem icon="diff" label="Changes" name="Changes, 3 files" count={3} />
      <NavItem icon="search" label="Search" hint="⌘K" />
    </>);
    const changes = screen.getByRole("button", { name: "Changes, 3 files" });
    expect(changes).toHaveTextContent(/^Changes$/);
    expect(changes.querySelector("[data-badge]")).toHaveAttribute("data-count", "3");
    expect(screen.getByRole("button", { name: "Search" })).toBeVisible();
  });

  it("stays focusable and does nothing while it has a reason", async () => {
    const onActivate = vi.fn();
    render(<NavItem icon="compose" label="New task" reason="Not now." onActivate={onActivate} />);
    const row = screen.getByRole("button", { name: "New task" });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveAccessibleDescription("Not now.");
    await userEvent.setup().click(row);
    expect(onActivate).not.toHaveBeenCalled();
  });
});
