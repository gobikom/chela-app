// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "./i18n";
import { ManagedApp } from "./ManagedApp";
import { FixtureSocket } from "./test/fixture-socket";

// #487: a reloaded desktop page has no token in its address; it asks the host and keeps the answer in memory only.
type Host = { __TAURI_INTERNALS__?: { invoke: (command: string, args?: object) => Promise<unknown> } };
const host = window as unknown as Host;
const TOKEN = "reloadTokenFixture_-0123456789abcdefghijklmnop";

afterEach(() => { cleanup(); delete host.__TAURI_INTERNALS__; localStorage.clear(); sessionStorage.clear(); });

function sockets() {
  const made = new Map<string, { socket: FixtureSocket; protocols: string[] }>();
  const open = (url: string, protocols: string[]) => { const socket = new FixtureSocket(); made.set(url, { socket, protocols }); return socket as unknown as WebSocket; };
  return { made, open };
}
const asked = (invoke: ReturnType<typeof vi.fn>) => invoke.mock.calls.filter(([command]) => command === "session_token").length;
const noToken = () => i18n.t("status.no_token");

describe("ManagedApp without a launch token", () => {
  it("on the desktop asks the host once and connects with the answer", async () => {
    const invoke = vi.fn(async () => TOKEN);
    host.__TAURI_INTERNALS__ = { invoke };
    const { made, open } = sockets();
    render(<ManagedApp token={null} open={open} />);
    // Before the answer: a plain connecting line, not the missing-token text.
    expect(screen.queryByText(noToken())).toBeNull();
    await act(async () => {});
    // The deck makes its own host calls once it runs; only this command is the subject.
    expect(asked(invoke)).toBe(1);
    const manage = made.get("ws://127.0.0.1:44125/manage");
    expect(manage?.protocols.some((p) => p.includes(TOKEN))).toBe(true);
    expect(screen.queryByText(noToken())).toBeNull();
    // Nothing the page can read after another reload holds the token.
    expect(location.href).not.toContain(TOKEN);
    expect(document.cookie).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
  });

  it.each([
    ["refuses", () => Promise.reject("session_token_failed")],
    ["throws", () => { throw new Error("x"); }],
    ["answers something that is not a token", async () => "not a token!"],
  ])("shows the missing-token view when the host %s", async (_name, answer) => {
    host.__TAURI_INTERNALS__ = { invoke: answer as () => Promise<unknown> };
    const { made, open } = sockets();
    render(<ManagedApp token={null} open={open} />);
    await act(async () => {});
    expect(screen.getByText(noToken())).toBeTruthy();
    expect(made.size).toBe(0);
  });

  it("on plain web shows the missing-token view at once and asks nothing", () => {
    const restore = vi.fn(async () => TOKEN);
    const { made, open } = sockets();
    render(<ManagedApp token={null} open={open} restore={restore} />);
    expect(screen.getByText(noToken())).toBeTruthy();
    expect(restore).not.toHaveBeenCalled();
    expect(made.size).toBe(0);
  });

  it("never asks when the launch gave a token", async () => {
    const invoke = vi.fn(async () => "other");
    host.__TAURI_INTERNALS__ = { invoke };
    const { made, open } = sockets();
    render(<ManagedApp token="fixture" open={open} />);
    await act(async () => {});
    expect(asked(invoke)).toBe(0);
    expect(made.get("ws://127.0.0.1:44125/manage")?.protocols.some((p) => p.includes("fixture"))).toBe(true);
  });

  it("drops an answer that arrives after the page is gone", async () => {
    let answer!: (token: string) => void;
    host.__TAURI_INTERNALS__ = { invoke: () => new Promise<string>((resolve) => { answer = resolve; }) };
    const { made, open } = sockets();
    const view = render(<ManagedApp token={null} open={open} />);
    view.unmount();
    await act(async () => { answer(TOKEN); });
    expect(made.size).toBe(0);
  });
});
