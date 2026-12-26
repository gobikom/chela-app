import { afterEach, describe, expect, it, vi } from "vitest";
import { restoreToken } from "./session-token";

type Host = { __TAURI_INTERNALS__?: { invoke: (command: string, args?: object) => Promise<unknown> } };
const host = window as unknown as Host;
const TOKEN = "k3Yt0kenFixture_-ABCdef0123456789abcdefghijk";

afterEach(() => { delete host.__TAURI_INTERNALS__; });

describe("restoreToken (#487)", () => {
  it("is null on plain web and asks nothing", async () => {
    expect(await restoreToken()).toBeNull();
  });

  it("asks the host's closed command with no argument and returns the token", async () => {
    const invoke = vi.fn(async () => TOKEN);
    host.__TAURI_INTERNALS__ = { invoke };
    expect(await restoreToken()).toBe(TOKEN);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("session_token");
  });

  it.each([
    ["a refusal", () => Promise.reject("session_token_failed")],
    ["a thrown error", () => { throw new Error("boom"); }],
    ["not a string", async () => ({ token: TOKEN })],
    ["an empty string", async () => ""],
    ["a string with a space", async () => "has space"],
    ["a string with markup", async () => "<img src=x>"],
    ["a string over its cap", async () => "a".repeat(129)],
  ])("is null for %s", async (_name, answer) => {
    host.__TAURI_INTERNALS__ = { invoke: answer as () => Promise<unknown> };
    expect(await restoreToken()).toBeNull();
  });
});
