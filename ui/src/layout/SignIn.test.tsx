import { useEffect } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import ja from "../i18n/ja.json";
import zh from "../i18n/zh-Hans.json";
import { LOGIN_REASONS, type LoginProvider } from "../bridge/ai-login";
import { loginHost } from "../test/login-host";
import { a11yViolations } from "../test/axe";
import type { Provider } from "../protocol";
import { applyEvent, cancellable, SignInDialog, SignInProvider, useSignIn, type Phase } from "./SignIn";

const CODE = "WDJB-MJHT";
let host = loginHost();
const onSignedIn = vi.fn();

function Harness({ provider = "chatgpt", source }: { provider?: Provider; source?: "settings" | "chat" }) {
  const s = useSignIn();
  const ask = s.ensure;
  useEffect(() => ask(), [ask]);
  return (
    <>
      <button type="button" onClick={() => s.open(provider, { source, onSignedIn })}>Opener</button>
      <output data-testid="state">{[String(s.available(provider)), s.active ?? "-", s.cancelledFor ?? "-", s.signedIn?.count ?? 0].join("|")}</output>
    </>
  );
}

async function mount(options: Parameters<typeof loginHost>[0] = {}, harness: Parameters<typeof Harness>[0] = {}, offered = true) {
  host = loginHost(options);
  host.install();
  const u = userEvent.setup();
  render(<SignInProvider><Harness {...harness} /></SignInProvider>);
  // The capability was asked and answered; whether the service is offered follows from it.
  await waitFor(() => expect(host.count("capability")).toBe(1));
  await waitFor(() => expect(screen.getByTestId("state").textContent?.startsWith(options.available === false || !offered ? "false" : "true")).toBe(true));
  return u;
}
const dialog = () => screen.getByRole("dialog");
async function openDevice(u: ReturnType<typeof userEvent.setup>, source?: "settings" | "chat") {
  await u.click(screen.getByRole("button", { name: "Opener" }));
  await screen.findByRole("dialog");
  void source;
  act(() => host.push({ type: "device", code: CODE, opened: true }));
  await screen.findByText(CODE);
}

beforeEach(async () => {
  onSignedIn.mockReset();
  await i18n.changeLanguage("en");
});
afterEach(() => { cleanup(); host.uninstall(); });

describe("applyEvent", () => {
  const cases: [Phase, Parameters<typeof applyEvent>[1], Phase][] = [
    [{ kind: "starting" }, { type: "device", code: CODE, opened: true }, { kind: "device", code: CODE, opened: true, waiting: false }],
    [{ kind: "device", code: CODE, opened: true, waiting: false }, { type: "waiting" }, { kind: "device", code: CODE, opened: true, waiting: true }],
    [{ kind: "starting" }, { type: "browser", opened: false }, { kind: "browser", opened: false }],
    [{ kind: "device", code: CODE, opened: true, waiting: true }, { type: "authorized" }, { kind: "finishing" }],
    [{ kind: "finishing" }, { type: "complete" }, { kind: "success" }],
    [{ kind: "finishing" }, { type: "failed", reason: "store", retryable: true }, { kind: "failed", reason: "store", retryable: true }],
    [{ kind: "finishing" }, { type: "device", code: "NEW-CODE", opened: true }, { kind: "finishing" }],
    [{ kind: "success" }, { type: "failed", reason: "other", retryable: true }, { kind: "success" }],
    [{ kind: "failed", reason: "other", retryable: true }, { type: "complete" }, { kind: "failed", reason: "other", retryable: true }],
  ];
  it.each(cases)("%j + %j", (from, event, to) => expect(applyEvent(from, event)).toEqual(to));

  it("can be stopped only before the approval", () => {
    expect(cancellable({ kind: "starting" })).toBe(true);
    expect(cancellable({ kind: "device", code: CODE, opened: true, waiting: false })).toBe(true);
    expect(cancellable({ kind: "browser", opened: true })).toBe(true);
    for (const phase of [{ kind: "finishing" }, { kind: "success" }, { kind: "failed", reason: "other", retryable: true }, { kind: "terminal" }] as Phase[]) expect(cancellable(phase)).toBe(false);
  });
});

describe("where it is offered", () => {
  it("is not offered on the plain web page, where there is no host", async () => {
    host = loginHost();
    render(<SignInProvider><Harness /></SignInProvider>);
    await act(async () => {});
    expect(screen.getByTestId("state").textContent).toBe("false|-|-|0");
    expect(host.invoke).not.toHaveBeenCalled();
  });

  it("is not offered when the chela is too old (the host says so)", async () => {
    await mount({ available: false });
    expect(screen.getByTestId("state").textContent).toBe("false|-|-|0");
  });

  it("is offered for ChatGPT and Grok only, never for the other services", async () => {
    for (const [provider, want] of [["chatgpt", "true"], ["grok", "true"], ["claude_code", "false"], ["anthropic", "false"], ["opencode", "false"]] as const) {
      host = loginHost();
      host.install();
      const view = render(<SignInProvider><Harness provider={provider} /></SignInProvider>);
      await waitFor(() => expect(host.count("capability")).toBe(1));
      await act(async () => {});
      expect(screen.getByTestId("state").textContent?.split("|")[0], provider).toBe(want);
      view.unmount();
      host.uninstall();
    }
  });

  it("opening a service the app cannot sign in to does nothing", async () => {
    const u = await mount({}, { provider: "anthropic" }, false);
    await u.click(screen.getByRole("button", { name: "Opener" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(host.count("start")).toBe(0);
  });
});

describe("the device sign-in", () => {
  it("shows the three steps, the code and the buttons, one state at a time", async () => {
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    const box = await screen.findByRole("dialog", { name: "Sign in to ChatGPT" });
    expect(within(box).getByText("Signing in…")).toBeInTheDocument();
    expect(within(box).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByTestId("state").textContent).toBe("true|chatgpt|-|0");
    expect(host.calls.find((c) => c.action === "start")).toEqual({ action: "start", provider: "chatgpt" });

    act(() => host.push({ type: "device", code: CODE, opened: true }));
    await within(box).findByText(CODE);
    expect(within(box).getByRole("button", { name: "Open sign-in page" })).toBeInTheDocument();
    expect(within(box).getByRole("button", { name: "Copy code" })).toBeInTheDocument();
    expect(within(box).getByText("Come back here. This window updates by itself when you’re done.")).toBeInTheDocument();
    expect(within(box).getByRole("button", { name: "Use Terminal instead" })).toBeInTheDocument();
    act(() => host.push({ type: "waiting" }));
    expect(await within(box).findByText("Waiting for you to finish in your browser…")).toBeInTheDocument();
    // The page was told no link: the dialog holds no address at all.
    expect(box.innerHTML).not.toMatch(/https?:/);
  });

  it("reads the code for a screen reader one character at a time, and the visible code is hidden from it", async () => {
    const u = await mount();
    await openDevice(u);
    const box = dialog();
    expect(screen.getByText(CODE)).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText(CODE)).toHaveAttribute("translate", "no");
    expect(within(box).getAllByText("W, D, J, B, dash, M, J, H, T").length).toBeGreaterThan(0);
    expect(box.querySelector('[role="status"].sr-only')?.textContent).toBe("Your code is W, D, J, B, dash, M, J, H, T. Enter it on the sign-in page.");
  });

  it("Open sign-in page asks the host to open it (the page never has the address)", async () => {
    const u = await mount();
    await openDevice(u);
    await u.click(screen.getByRole("button", { name: "Open sign-in page" }));
    await waitFor(() => expect(host.count("open_page")).toBe(1));
    expect(host.calls.find((c) => c.action === "open_page")).toEqual({ action: "open_page", id: 1 });
  });

  it("Copy code puts the code on the clipboard and says so", async () => {
    const u = await mount();
    await openDevice(u);
    await u.click(screen.getByRole("button", { name: "Copy code" }));
    expect(await navigator.clipboard.readText()).toBe(CODE);
    expect(await screen.findByRole("button", { name: "Code copied" })).toBeInTheDocument();
  });

  it("goes through approval to success, refreshes the caller and gives focus back to the opener", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "waiting" }));
    act(() => host.push({ type: "authorized" }));
    expect(await screen.findByText("Almost done. Saving your sign-in…")).toBeInTheDocument();
    act(() => host.push({ type: "complete" }, true));
    expect(await screen.findByText("You’re signed in to ChatGPT.")).toBeInTheDocument();
    const done = screen.getByRole("button", { name: "Done" });
    expect(done).toHaveFocus();
    await u.click(done);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("state").textContent).toBe("true|-|-|1");
    expect(screen.getByRole("button", { name: "Opener" })).toHaveFocus();
  });

  it("says to send the message again when it was opened from the chat", async () => {
    const u = await mount({}, { source: "chat" });
    await openDevice(u);
    act(() => host.push({ type: "authorized" }));
    act(() => host.push({ type: "complete" }, true));
    expect(await screen.findByText("You’re signed in to ChatGPT. Send your message again.")).toBeInTheDocument();
  });

  it("a Thai page gets Thai words and the dash is spelled in Thai", async () => {
    await i18n.changeLanguage("th");
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await screen.findByRole("dialog", { name: "เข้าสู่ระบบ ChatGPT" });
    act(() => host.push({ type: "device", code: CODE, opened: true }));
    await screen.findByText(CODE);
    expect(within(dialog()).getAllByText("W, D, J, B, ขีด, M, J, H, T").length).toBeGreaterThan(0);
    expect(within(dialog()).getByRole("button", { name: "คัดลอกรหัส" })).toBeInTheDocument();
  });
});

describe("Esc and Cancel", () => {
  it("Cancel before approval stops the login, closes the dialog and remembers it was cancelled", async () => {
    const u = await mount();
    await openDevice(u);
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(host.count("cancel")).toBe(1);
    expect(screen.getByTestId("state").textContent).toBe("true|-|chatgpt|0");
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("Esc is Cancel before approval", async () => {
    const u = await mount();
    await openDevice(u);
    await u.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(host.count("cancel")).toBe(1);
  });

  it("Cancel while it is still starting stops it as soon as the host has an id", async () => {
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await screen.findByRole("dialog");
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(host.count("cancel")).toBe(1);
  });

  it("after approval there is no Cancel and Esc does nothing: chela is storing the login", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "authorized" }));
    await screen.findByText("Almost done. Saving your sign-in…");
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Use Terminal instead" })).toBeNull();
    await u.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(host.count("cancel")).toBe(0);
    // It ends by itself.
    act(() => host.push({ type: "complete" }, true));
    expect(await screen.findByText("You’re signed in to ChatGPT.")).toBeInTheDocument();
  });

  it("a Cancel that comes too late (approved a moment ago) leaves the dialog open and it carries on", async () => {
    const u = await mount({ cancel: "too_late" });
    await openDevice(u);
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(host.count("cancel")).toBe(1));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    act(() => host.push({ type: "authorized" }));
    expect(await screen.findByText("Almost done. Saving your sign-in…")).toBeInTheDocument();
  });

  it("Esc closes a finished sign-in (a failure), without asking the host to cancel anything", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "timed_out", retryable: true }, true));
    await screen.findByRole("alert");
    await u.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(host.count("cancel")).toBe(0);
    expect(screen.getByTestId("state").textContent).toBe("true|-|-|0");
  });

  it("closing the page while it can be stopped stops it", async () => {
    const u = await mount();
    await openDevice(u);
    cleanup();
    await waitFor(() => expect(host.count("cancel")).toBe(1));
  });
});

describe("failures", () => {
  const REASON_WORDS: Record<(typeof LOGIN_REASONS)[number], string> = {
    timed_out: "It took too long, so the sign-in stopped.",
    denied: "The sign-in was turned down in the browser.",
    network: "chela couldn’t reach the sign-in service. Check your internet connection.",
    service: "The sign-in service didn’t answer as expected. Try again in a moment.",
    config_invalid: "chela’s sign-in setup looks wrong, so it stopped. Update chela, then try again.",
    store: "chela couldn’t save your sign-in on this computer.",
    callback: "chela couldn’t start the sign-in on this computer. Close other sign-in windows, then try again.",
    cancelled: "Something went wrong.",
    other: "Something went wrong.",
  };
  it.each(LOGIN_REASONS.filter((r) => r !== "cancelled"))("shows the fixed words for %s, then that nothing was saved", async (reason) => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason, retryable: false }, true));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(REASON_WORDS[reason])).toBeInTheDocument();
    expect(within(alert).getByText("Nothing was saved.")).toBeInTheDocument();
    expect(within(dialog()).getByRole("heading", { name: "Couldn’t sign in" })).toBeInTheDocument();
  });

  it("a retryable failure offers Try again, which starts a new sign-in; a final one only Close", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "network", retryable: true }, true));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();
    await u.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(host.count("start")).toBe(2));
    act(() => host.push({ type: "device", code: "NEXT-CODE", opened: true }));
    expect(await screen.findByText("NEXT-CODE")).toBeInTheDocument();
    act(() => host.push({ type: "failed", reason: "config_invalid", retryable: false }, true));
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await u.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an event the page does not know ends as a plain failure, not a silent success", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "from_the_future", retryable: true }, true));
    expect(await screen.findByText("Something went wrong.")).toBeInTheDocument();
    expect(screen.queryByText("You’re signed in to ChatGPT.")).toBeNull();
  });

  it("a host that no longer knows the sign-in is a failure", async () => {
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await screen.findByRole("dialog");
    host.invoke.mockImplementation(async (_c, args) => (args?.request?.action === "next" ? { outcome: "unknown" } : { outcome: "other" }));
    act(() => host.push({ type: "waiting" }));
    expect(await screen.findByText("Something went wrong.")).toBeInTheDocument();
  });

  it("a host that refuses to start (another sign-in is running) is a failure with Try again", async () => {
    const u = await mount();
    host.invoke.mockImplementation(async (_c, args) => (args?.request?.action === "start" ? { outcome: "busy" } : { outcome: "other" }));
    await u.click(screen.getByRole("button", { name: "Opener" }));
    expect(await screen.findByText("Something went wrong.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("Use Terminal instead", () => {
  it("stops the login and shows the command, and the dialog stays open until Close", async () => {
    const u = await mount();
    await openDevice(u);
    await u.click(screen.getByRole("button", { name: "Use Terminal instead" }));
    expect(await screen.findByText("chela login codex")).toBeInTheDocument();
    expect(host.count("cancel")).toBe(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByTestId("state").textContent).toBe("true|chatgpt|-|0");
    await u.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // Closing it was not "cancelled": nothing was running.
    expect(screen.getByTestId("state").textContent).toBe("true|-|-|0");
  });

  it("shows Grok's own command", async () => {
    const u = await mount({}, { provider: "grok" });
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await screen.findByRole("dialog", { name: "Sign in to Grok" });
    act(() => host.push({ type: "device", code: CODE, opened: false }));
    await u.click(await screen.findByRole("button", { name: "Use Terminal instead" }));
    expect(await screen.findByText("chela login grok")).toBeInTheDocument();
  });

  it("is not offered once chela is storing the login", async () => {
    const u = await mount({ cancel: "too_late" });
    await openDevice(u);
    act(() => host.push({ type: "authorized" }));
    await screen.findByText("Almost done. Saving your sign-in…");
    expect(screen.queryByRole("button", { name: "Use Terminal instead" })).toBeNull();
  });
});

describe("the browser sign-in (Claude)", () => {
  const renderClaude = async () => {
    host = loginHost();
    host.install();
    const onClose = vi.fn();
    const u = userEvent.setup();
    render(<SignInDialog provider="claude" source="settings" onClose={onClose} />);
    await screen.findByRole("dialog", { name: "Sign in to Claude" });
    return { u, onClose };
  };

  it("says the browser was opened and waits", async () => {
    await renderClaude();
    act(() => host.push({ type: "browser", opened: true }));
    expect(await screen.findByText("We opened your browser. Sign in to Claude there, then come back here.")).toBeInTheDocument();
    expect(screen.getByText("Waiting for you to finish in your browser…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open sign-in page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Use Terminal instead" })).toBeNull();
  });

  it("when the browser could not be opened it offers the button, which asks the host (the page has no link)", async () => {
    const { u } = await renderClaude();
    act(() => host.push({ type: "browser", opened: false }));
    await screen.findByText("We couldn’t open your browser.");
    expect(screen.getByText("Press the button to open the sign-in page yourself, then come back here.")).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: "Open sign-in page" }));
    await waitFor(() => expect(host.count("open_page")).toBe(1));
    expect(dialog().innerHTML).not.toMatch(/https?:/);
  });
});

describe("a11y and wording", () => {
  it("has no axe violations in any state, and a labelled modal dialog", async () => {
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    const states: (() => void)[] = [
      () => {},
      () => host.push({ type: "device", code: CODE, opened: true }),
      () => host.push({ type: "authorized" }),
      () => host.push({ type: "failed", reason: "timed_out", retryable: true }, true),
    ];
    for (const step of states) {
      act(step);
      await act(async () => {});
      const box = await screen.findByRole("dialog");
      expect(box).toHaveAttribute("aria-modal", "true");
      expect(box).toHaveAccessibleName();
      const { failing } = await a11yViolations(box);
      expect(failing).toEqual([]);
    }
  });

  it("keeps Tab inside the dialog and makes the page behind inert", async () => {
    const u = await mount();
    await openDevice(u);
    expect(screen.getByRole("button", { name: "Opener", hidden: true }).closest("[inert]")).not.toBeNull();
    const first = screen.getByRole("button", { name: "Open sign-in page" });
    expect(first).toHaveFocus();
    for (let i = 0; i < 8; i++) {
      await u.tab();
      expect(dialog().contains(document.activeElement)).toBe(true);
    }
    await u.tab({ shift: true });
    expect(dialog().contains(document.activeElement)).toBe(true);
  });

  it("every sign-in string exists in EN, TH, JA and ZH with the same {{holes}}, and none says bridge or a technical word", () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("ai.login.") || k === "err.sign_in_required.fix_login");
    expect(keys.length).toBeGreaterThanOrEqual(38);
    const holes = (value: string) => (value.match(/{{\w+}}/g) ?? []).sort();
    for (const [lang, dict] of [["th", th], ["ja", ja], ["zh", zh]] as const) {
      for (const key of keys) {
        const value = (dict as Record<string, string>)[key];
        expect(value, `${lang} ${key}`).toBeTruthy();
        expect(holes(value!), `${lang} ${key}`).toEqual(holes((en as Record<string, string>)[key]!));
      }
    }
    for (const dict of [en, th, ja, zh] as Record<string, string>[]) {
      for (const key of keys) {
        const value = dict[key]!;
        expect(value, key).not.toMatch(/bridge/i);
        expect(value, key).not.toMatch(/device code|oauth|token|http/i);
      }
    }
  });

  it("every failure reason has words in every language", () => {
    for (const reason of LOGIN_REASONS.filter((r) => r !== "cancelled")) {
      for (const dict of [en, th, ja, zh] as Record<string, string>[]) expect(dict[`ai.login.failed.${reason}`], reason).toBeTruthy();
    }
    expect<LoginProvider[]>(["claude", "chatgpt", "grok"]).toHaveLength(3);
  });
});
