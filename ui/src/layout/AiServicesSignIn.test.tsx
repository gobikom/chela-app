// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { resetHostCapability } from "../bridge/ai-services";
import { loginHost } from "../test/login-host";
import { AiServices } from "./AiServices";
import { SignInProvider } from "./SignIn";

let host = loginHost();
let chatgpt: "needs_sign_in" | "signed_in" = "needs_sign_in";
const status = () => ({
  outcome: "status", keys: true, checkable: true, live: true, problem: null, notice: null, saved: [], models: [],
  services: [{ provider: "chatgpt", state: chatgpt }, { provider: "grok", state: "signed_in" }, { provider: "anthropic", state: "unknown" }, { provider: "openai", state: "unknown" }, { provider: "deepseek", state: "unknown" }, { provider: "zai", state: "unknown" }, { provider: "opencode", state: "unknown" }],
});

async function page(options: Parameters<typeof loginHost>[0] = {}) {
  host = loginHost(options);
  host.install();
  resetHostCapability();
  const base = host.invoke.getMockImplementation()!;
  host.invoke.mockImplementation(async (command: string, args?: { request?: { action: string } }) => {
    if (command === "ai_services") return args?.request?.action === "status" ? status() : { outcome: "capability", keys: true };
    return base(command, args as never);
  });
  render(<SignInProvider><AiServices /></SignInProvider>);
  await screen.findByText("Needs sign-in");
  await waitFor(() => expect(host.count("capability")).toBe(1));
  await act(async () => {});
  return userEvent.setup();
}
const statusCalls = () => host.invoke.mock.calls.filter((c) => c[0] === "ai_services" && (c[1] as { request: { action: string } }).request.action === "status").length;

beforeEach(async () => { chatgpt = "needs_sign_in"; await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); host.uninstall(); resetHostCapability(); });

describe("Settings › AI services sign-in (#434)", () => {
  it("a signed-out ChatGPT row has a Sign in button instead of the command; Claude and the key rows have none", async () => {
    await page();
    const row = screen.getByText("Your ChatGPT plan").closest("li")!;
    expect(within(row).getByRole("button", { name: "Sign in ChatGPT" })).toBeInTheDocument();
    expect(within(row).queryByText("chela login codex")).toBeNull();
    // Claude Code row: the host cannot sign it in from here, so it keeps its note.
    const claude = screen.getByText("Your Claude plan, through Claude Code").closest("li")!;
    expect(within(claude).queryByRole("button", { name: /^Sign in/ })).toBeNull();
    // Only the signed-out ChatGPT row has the first-time button (signed-in Grok has "Sign in again").
    expect(screen.getAllByRole("button", { name: /^Sign in (?!again)/ })).toHaveLength(1);
  });

  it("a signed-in Grok row offers Sign in again, which opens the dialog directly (no hidden command)", async () => {
    const u = await page();
    const row = screen.getByText("Your Grok subscription").closest("li")!;
    await u.click(within(row).getByRole("button", { name: "Sign in again Grok" }));
    expect(await screen.findByRole("dialog", { name: "Sign in to Grok" })).toBeInTheDocument();
    expect(host.calls.find((c) => c.action === "start")).toEqual({ action: "start", provider: "grok" });
  });

  it("while signing in the row says so; on success the status is read again and the row says Signed in", async () => {
    const u = await page();
    const before = statusCalls();
    await u.click(screen.getByRole("button", { name: "Sign in ChatGPT" }));
    const box = await screen.findByRole("dialog");
    expect(screen.getAllByText("Signing in…").length).toBeGreaterThan(1);
    act(() => host.push({ type: "device", code: "WDJB-MJHT", opened: true }));
    await within(box).findByText("WDJB-MJHT");
    act(() => host.push({ type: "authorized" }));
    chatgpt = "signed_in";
    act(() => host.push({ type: "complete" }, true));
    await u.click(await within(box).findByRole("button", { name: "Done" }));
    await waitFor(() => expect(statusCalls()).toBeGreaterThan(before));
    const row = screen.getByText("Your ChatGPT plan").closest("li")!;
    await waitFor(() => expect(within(row).getByText("Signed in")).toBeInTheDocument());
    expect(within(row).getByRole("button", { name: "Sign in again ChatGPT" })).toBeInTheDocument();
  });

  it("a cancelled sign-in says so on the row, with nothing saved", async () => {
    const u = await page();
    await u.click(screen.getByRole("button", { name: "Sign in ChatGPT" }));
    await screen.findByRole("dialog");
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const row = screen.getByText("Your ChatGPT plan").closest("li")!;
    expect(within(row).getByRole("status")).toHaveTextContent("Sign-in cancelled. Nothing was saved.");
    expect(within(row).getByRole("button", { name: "Sign in ChatGPT" })).toHaveFocus();
  });

  it("with an old chela (the host says no) the rows are today's: the Terminal command", async () => {
    await page({ available: false });
    const row = screen.getByText("Your ChatGPT plan").closest("li")!;
    expect(within(row).getByText("chela login codex")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Sign in (ChatGPT|Grok)/ })).toBeNull();
  });
});
