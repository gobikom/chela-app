import { afterEach, describe, expect, it, vi } from "vitest";
import { addConnector, canManageConnectors, forgetConnectorFiles, listConnectors, pickConnectorFile, removeConnector, setConnectorEnabled, testConnector } from "./connectors";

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
    expect(await pickConnectorFile("token")).toEqual({ kind: "failed" });
    expect(await addConnector({ name: "a", transport: "web", url: "https://a.example" })).toBe("failed");
    expect(await removeConnector("a")).toBe("failed");
    expect(await testConnector("a")).toEqual({ kind: "failed" });
    await forgetConnectorFiles();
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

  it("sends file ids and never a path", async () => {
    const invoke = desktop({ outcome: "added" });
    await addConnector({ name: "gh", transport: "web", url: "https://a.example", tokenFile: 7, autoload: false, timeoutSecs: 60, replace: true });
    expect(invoke.mock.calls[0]?.[1]).toEqual({ request: {
      action: "add", name: "gh", transport: "web", url: "https://a.example", command: null, args: [], token_file: 7, env_file: null,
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
    for (const outcome of ["added", "exists", "invalid", "rejected", "file_problem", "not_saved", "busy", "unavailable"]) {
      desktop({ outcome });
      expect(await addConnector({ name: "a", transport: "web", url: "https://a.example" })).toBe(outcome);
    }
    for (const odd of [{ outcome: "weird" }, { outcome: "failed" }, null]) {
      desktop(odd);
      expect(await addConnector({ name: "a", transport: "web", url: "https://a.example" })).toBe("failed");
    }
    desktop(() => { throw new Error("C:\\secret\\path"); });
    expect(await addConnector({ name: "a", transport: "web", url: "https://a.example" })).toBe("failed");
  });

  it("reads a pick as an id and a name, and the wait codes as not now", async () => {
    desktop({ outcome: "picked", id: 3, name: "token.txt" });
    expect(await pickConnectorFile("token")).toEqual({ kind: "picked", file: { id: 3, name: "token.txt" } });
    desktop({ outcome: "cancelled" });
    expect(await pickConnectorFile("env")).toEqual({ kind: "cancelled" });
    for (const bad of [{ outcome: "picked", id: 0, name: "x" }, { outcome: "picked", id: 1.5, name: "x" }, { outcome: "picked", id: 1 }, { outcome: "failed" }]) {
      desktop(bad);
      expect(await pickConnectorFile("env")).toEqual({ kind: "failed" });
    }
    for (const [code, kind] of [["picker_cooling", "wait"], ["picker_busy", "wait"], ["connectors_failed", "failed"]] as const) {
      desktop(() => { throw code; });
      expect(await pickConnectorFile("token")).toEqual({ kind });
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
