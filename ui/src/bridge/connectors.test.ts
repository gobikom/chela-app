import { afterEach, describe, expect, it, vi } from "vitest";
import { addConnector, beginConnectorSession, canManageConnectors, forgetConnectorFiles, listConnectors, pickConnectorFile, releaseConnectorFile, removeConnector, setConnectorEnabled, testConnector } from "./connectors";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; });
const desktop = (answer: unknown | ((args: { request: Record<string, unknown> }) => unknown)) => {
  const invoke = vi.fn(async (_command: string, args?: object) => (typeof answer === "function" ? (answer as (a: object) => unknown)(args ?? {}) : answer));
  w.__TAURI_INTERNALS__ = { invoke };
  return invoke;
};

describe("connectors bridge", () => {
  it("is off on plain web and every call fails closed there", async () => {
    expect(canManageConnectors()).toBe(false);
    expect(await listConnectors()).toEqual({ kind: "failed" });
    expect(await pickConnectorFile("token", 1)).toEqual({ kind: "failed" });
    expect(await addConnector({ session: 1, name: "a", transport: "web", url: "https://a.example" })).toBe("failed");
    expect(await removeConnector("a")).toBe("failed");
    expect(await testConnector("a")).toEqual({ kind: "failed" });
    await forgetConnectorFiles(1);
  });

  it("sends one closed request to the one command", async () => {
    const invoke = desktop({ outcome: "done" });
    expect(canManageConnectors()).toBe(true);
    await setConnectorEnabled("gh", false);
    await removeConnector("gh");
    expect(invoke.mock.calls).toEqual([
      ["connectors", { request: { action: "disable", name: "gh" } }],
      ["connectors", { request: { action: "remove", name: "gh" } }],
    ]);
  });

  it("sends only an added program to the execution command, with the language, and the rest to the other", async () => {
    const invoke = desktop({ outcome: "done" });
    await setConnectorEnabled("gh", true);
    await testConnector("gh");
    await addConnector({ session: 1, name: "p", transport: "program", command: "npx", args: ["-y"] });
    await addConnector({ session: 1, name: "w", transport: "web", url: "https://a.example" });
    await setConnectorEnabled("gh", false);
    await removeConnector("gh");
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(["connectors", "connectors", "connectors_exec", "connectors", "connectors", "connectors"]);
    expect(invoke.mock.calls[2]?.[1]).toMatchObject({ lang: expect.stringMatching(/^(en|th|ja|zh_hans)$/) });
    expect(invoke.mock.calls[3]?.[1]).not.toHaveProperty("lang");
  });

  it("starts a session, releases one file and forgets them all", async () => {
    const invoke = desktop({ outcome: "session", id: 9 });
    expect(await beginConnectorSession()).toBe(9);
    desktop({ outcome: "session", id: 0 });
    expect(await beginConnectorSession()).toBeNull();
    desktop(null);
    expect(await beginConnectorSession()).toBeNull();
    const second = desktop({ outcome: "done" });
    await releaseConnectorFile(4);
    await forgetConnectorFiles(9);
    expect(second.mock.calls).toEqual([["connectors", { request: { action: "release", id: 4 } }], ["connectors", { request: { action: "forget", session: 9 } }]]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("never lets an address secret or a program option out of the one request, and never reads it back", async () => {
    const invoke = desktop({ outcome: "added", args: ["ARG-SENTINEL"], url: "https://u:URL-SENTINEL@a.example" });
    const spy = vi.spyOn(console, "log");
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    const outcome = await addConnector({ session: 1, name: "p", transport: "program", command: "npx", args: ["ARG-SENTINEL"] });
    expect(outcome).toBe("added");
    for (const sink of [spy, warn, error]) expect(JSON.stringify(sink.mock.calls)).not.toContain("SENTINEL");
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("reads too_long and denied for an add, and unconfirmed for a remove", async () => {
    for (const outcome of ["denied", "too_long"]) {
      desktop({ outcome });
      expect(await addConnector({ session: 1, name: "p", transport: "program", command: "npx" })).toBe(outcome);
    }
    desktop({ outcome: "unconfirmed" });
    expect(await removeConnector("gh")).toBe("unconfirmed");
  });

  it("sends file ids and never a path", async () => {
    const invoke = desktop({ outcome: "added" });
    await addConnector({ session: 1, name: "gh", transport: "web", url: "https://a.example", tokenFile: 7, autoload: false, timeoutSecs: 60, replace: true });
    expect(invoke.mock.calls[0]?.[1]).toEqual({ request: {
      action: "add", session: 1, name: "gh", transport: "web", url: "https://a.example", command: null, args: [], token_file: 7, env_file: null,
      autoload: false, timeout_secs: 60, replace: true,
    } });
  });

  it("reads a list into rows and refuses a malformed one whole", async () => {
    desktop({ outcome: "listed", connectors: [
      { name: "gh", transport: "web", target: "https://a.example", enabled: true, token: true, env_count: 0, timeout_secs: null },
      { name: null, transport: "program", target: null, enabled: false, token: false, env_count: 2, timeout_secs: 60 },
    ] });
    expect(await listConnectors()).toEqual({ kind: "ok", rows: [
      { name: "gh", transport: "web", target: "https://a.example", enabled: true, token: true, envCount: 0, timeoutSecs: null },
      { name: null, transport: "program", target: null, enabled: false, token: false, envCount: 2, timeoutSecs: 60 },
    ] });
    for (const bad of [
      { outcome: "listed", connectors: "x" },
      { outcome: "listed", connectors: [{ name: "bad name!", transport: "web", enabled: true, token: false }] },
      { outcome: "listed", connectors: [{ name: "a", transport: "ssh", enabled: true, token: false }] },
      { outcome: "listed", connectors: [{ name: "a", transport: "web", enabled: "yes", token: false }] },
      { outcome: "surprise" }, null, "text",
    ]) {
      desktop(bad);
      expect(await listConnectors(), JSON.stringify(bad)).toEqual({ kind: "failed" });
    }
    desktop({ outcome: "busy" });
    expect(await listConnectors()).toEqual({ kind: "busy" });
    desktop({ outcome: "unavailable" });
    expect(await listConnectors()).toEqual({ kind: "unavailable" });
  });

  it("maps add outcomes to a closed set", async () => {
    for (const outcome of ["added", "exists", "invalid", "rejected", "file_problem", "unconfirmed", "denied", "busy", "unavailable"]) {
      desktop({ outcome });
      expect(await addConnector({ session: 1, name: "a", transport: "web", url: "https://a.example" })).toBe(outcome);
    }
    for (const odd of [{ outcome: "weird" }, { outcome: "failed" }, null]) {
      desktop(odd);
      expect(await addConnector({ session: 1, name: "a", transport: "web", url: "https://a.example" })).toBe("failed");
    }
    desktop(() => { throw new Error("C:\\secret\\path"); });
    expect(await addConnector({ session: 1, name: "a", transport: "web", url: "https://a.example" })).toBe("failed");
  });

  it("reads a pick as an id and a name, and the wait codes as not now", async () => {
    desktop({ outcome: "picked", id: 3, name: "token.txt" });
    expect(await pickConnectorFile("token", 1)).toEqual({ kind: "picked", file: { id: 3, name: "token.txt" } });
    desktop({ outcome: "cancelled" });
    expect(await pickConnectorFile("env", 1)).toEqual({ kind: "cancelled" });
    for (const bad of [{ outcome: "picked", id: 0, name: "x" }, { outcome: "picked", id: 1.5, name: "x" }, { outcome: "picked", id: 1 }, { outcome: "failed" }]) {
      desktop(bad);
      expect(await pickConnectorFile("env", 1)).toEqual({ kind: "failed" });
    }
    for (const [code, kind] of [["picker_cooling", "wait"], ["picker_busy", "wait"], ["connectors_failed", "failed"]] as const) {
      desktop(() => { throw code; });
      expect(await pickConnectorFile("token", 1)).toEqual({ kind });
    }
  });

  it("reads a test result as a closed status", async () => {
    desktop({ outcome: "tested", status: "ok", tool_count: 12 });
    expect(await testConnector("gh")).toEqual({ kind: "tested", status: "ok", toolCount: 12 });
    desktop({ outcome: "tested", status: "timeout" });
    expect(await testConnector("gh")).toEqual({ kind: "tested", status: "timeout", toolCount: null });
    desktop({ outcome: "tested", status: "exploded" });
    expect(await testConnector("gh")).toEqual({ kind: "failed" });
    desktop({ outcome: "failed" });
    expect(await testConnector("gh")).toEqual({ kind: "failed" });
  });
});
