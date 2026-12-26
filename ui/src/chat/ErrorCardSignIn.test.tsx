import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { SignInProvider } from "../layout/SignIn";
import { loginHost } from "../test/login-host";
import { ErrorCard } from "./ErrorCard";
import type { Provider } from "../protocol";

let host = loginHost();
afterEach(() => { cleanup(); host.uninstall(); });
beforeEach(async () => { await i18n.changeLanguage("en"); });

async function card(provider: Provider | null, options: Parameters<typeof loginHost>[0] = {}) {
  host = loginHost(options);
  host.install();
  const onNewTask = vi.fn();
  render(<SignInProvider><ErrorCard reason="sign_in_required" provider={provider} canSwitch onNewTask={onNewTask} /></SignInProvider>);
  // A card for a service the app can sign in to asks the host once whether it can; any other card asks nothing.
  if (provider === "chatgpt" || provider === "grok") await waitFor(() => expect(host.count("capability")).toBe(1));
  else expect(host.count("capability")).toBe(0);
  await act(async () => {});
  return { u: userEvent.setup(), onNewTask };
}

describe("first paint of the sign-in card (#543)", () => {
  it("while the host has not answered, a neutral line stands in for the fix and the Terminal steps; then the right fix shows", async () => {
    host = loginHost();
    host.install();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const base = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation(async (command: string, args?: { request?: { action: string } }) => {
      if (args?.request?.action === "capability") await gate;
      return base(command, args as never);
    });
    render(<SignInProvider><ErrorCard reason="sign_in_required" provider="chatgpt" canSwitch onNewTask={vi.fn()} /></SignInProvider>);
    expect(screen.getByText("Checking how to sign in…")).toBeInTheDocument();
    expect(screen.queryByText(/chela login/)).toBeNull();
    expect(screen.queryByText("In Terminal, run:")).toBeNull();
    expect(screen.queryByText("Sign in again, then send your message again.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in ChatGPT" })).toBeNull();
    await act(async () => { open(); });
    expect(await screen.findByRole("button", { name: "Sign in ChatGPT" })).toBeInTheDocument();
    expect(screen.getByText("Sign in again, then send your message again.")).toBeInTheDocument();
    expect(screen.queryByText("Checking how to sign in…")).toBeNull();
    expect(screen.queryByText(/chela login/)).toBeNull();
  });

  it("a host that cannot sign in ends the wait with the Terminal steps", async () => {
    await card("chatgpt", { available: false });
    expect(screen.queryByText("Checking how to sign in…")).toBeNull();
    expect(screen.getByText(/chela login/)).toBeInTheDocument();
  });
});

describe("the sign-in error card (#434)", () => {
  it.each([["chatgpt", "ChatGPT"], ["grok", "Grok"]] as const)("%s: Sign in is the main action next to Start a new task, and the Terminal command is behind the dialog", async (provider, name) => {
    await card(provider);
    const sign = screen.getByRole("button", { name: `Sign in ${name}` });
    expect(sign).toHaveAttribute("data-error-action", "sign-in");
    expect(sign.className).toContain("bg-accent");
    expect(screen.getByRole("button", { name: "Start a new task with another AI service" })).toBeInTheDocument();
    expect(screen.getByText("Sign in again, then send your message again.")).toBeInTheDocument();
    expect(screen.queryByText(/chela login/)).toBeNull();
    expect(screen.queryByText("In Terminal, run:")).toBeNull();
  });

  it("opens the dialog, and after success the card says so instead of the failure (it replays nothing)", async () => {
    const { u } = await card("chatgpt");
    await u.click(screen.getByRole("button", { name: "Sign in ChatGPT" }));
    const box = await screen.findByRole("dialog", { name: "Sign in to ChatGPT" });
    act(() => host.push({ type: "device", code: "WDJB-MJHT", opened: true }));
    await within(box).findByText("WDJB-MJHT");
    act(() => host.push({ type: "authorized" }));
    act(() => host.push({ type: "complete" }, true));
    expect(await within(box).findByText("You’re signed in to ChatGPT. Send your message again.")).toBeInTheDocument();
    await u.click(within(box).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const strip = document.querySelector('[data-error-card="signed_in"]') as HTMLElement;
    expect(strip).toHaveTextContent("You’re signed in to ChatGPT. Send your message again.");
    expect(document.querySelector('[data-error-card="sign_in_required"]')).toBeNull();
    // Nothing was sent: the only host calls are the sign-in's own.
    expect(host.invoke.mock.calls.every((c) => c[0] === "ai_login" || c[0] === "ai_services")).toBe(true);
  });

  it("a cancelled or failed sign-in leaves the failure card as it was", async () => {
    const { u } = await card("grok");
    await u.click(screen.getByRole("button", { name: "Sign in Grok" }));
    await screen.findByRole("dialog");
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.querySelector('[data-error-card="sign_in_required"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "Sign in Grok" })).toHaveFocus();
  });

  it("where the app cannot sign in (an old chela) the card is today's: the command, no button", async () => {
    await card("chatgpt", { available: false });
    expect(screen.queryByRole("button", { name: /^Sign in/ })).toBeNull();
    expect(screen.getByText("chela login codex")).toBeInTheDocument();
    expect(screen.getByText("Sign in again in Terminal, then send your message again.")).toBeInTheDocument();
  });

  it("has no Sign in for a service chela cannot sign in to, even when the host can", async () => {
    for (const provider of ["claude_code", "anthropic", "opencode", null] as const) {
      cleanup();
      await card(provider);
      expect(screen.queryByRole("button", { name: /^Sign in/ }), String(provider)).toBeNull();
    }
  });

  it("on the plain web page there is no host: the command stays", async () => {
    host = loginHost();
    render(<SignInProvider><ErrorCard reason="sign_in_required" provider="grok" canSwitch onNewTask={() => {}} /></SignInProvider>);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: /^Sign in/ })).toBeNull();
    expect(screen.getByText("chela login grok")).toBeInTheDocument();
  });

  it("other failures never get a Sign in button", async () => {
    host = loginHost();
    host.install();
    render(<SignInProvider><ErrorCard reason="usage_limit" provider="chatgpt" canSwitch onNewTask={() => {}} /></SignInProvider>);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: /^Sign in/ })).toBeNull();
  });
});
