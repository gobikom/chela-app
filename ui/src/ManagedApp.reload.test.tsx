// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "./i18n";
import { ManagedApp } from "./ManagedApp";
import { FixtureSocket } from "./test/fixture-socket";

// #487: a reloaded desktop page has no token in its address until the host navigates it back (nav.rs, #79). Meanwhile it says "connecting",
// not "open chela from the link". Knowing the desktop host is present asks nothing and reads no secret.
type Host = { __TAURI_INTERNALS__?: { invoke: (command: string, args?: object) => Promise<unknown> } };
const host = window as unknown as Host;
afterEach(() => { cleanup(); delete host.__TAURI_INTERNALS__; });

const noToken = () => i18n.t("status.no_token");
const connecting = () => i18n.t("tabs.manager.connecting");

it("on the desktop, without a token, shows the connecting line and opens no socket and no host call", () => {
  const invoke = vi.fn(async () => undefined);
  host.__TAURI_INTERNALS__ = { invoke };
  const open = vi.fn(() => new FixtureSocket() as unknown as WebSocket);
  render(<ManagedApp token={null} open={open} />);
  expect(screen.getByText(connecting())).toBeTruthy();
  expect(screen.queryByText(noToken())).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("on plain web, without a token, still shows the missing-token text", () => {
  render(<ManagedApp token={null} />);
  expect(screen.getByText(noToken())).toBeTruthy();
  expect(screen.queryByText(connecting())).toBeNull();
});

it("with a token the session connects, desktop or not", () => {
  host.__TAURI_INTERNALS__ = { invoke: vi.fn(async () => undefined) };
  const sockets = new Map<string, string[]>();
  const open = (url: string, protocols: string[]) => { sockets.set(url, protocols); return new FixtureSocket() as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  expect(sockets.get("ws://127.0.0.1:44125/manage")?.some((p) => p.includes("fixture"))).toBe(true);
});
