// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

beforeEach(async () => { await i18n.changeLanguage("en"); });

async function openDialog() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [], recent_folders: ["~/Downloads"] }));
  const user = userEvent.setup();
  const plus = plusButton();
  await user.click(plus);
  return { user, plus, dialog: screen.getByRole("dialog") };
}

it("scrolls instead of clipping when the window is short or zoomed (F2)", async () => {
  const { dialog } = await openDialog();
  expect(dialog).toHaveClass("max-h-full", "overflow-y-auto");
  expect(dialog.parentElement).toHaveClass("overflow-y-auto");
});

it("still traps Tab, closes on Esc and returns focus to the opener", async () => {
  const { user, plus, dialog } = await openDialog();
  await user.tab({ shift: true });
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(plus).toHaveFocus();
});
