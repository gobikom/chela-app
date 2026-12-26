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
import { buttonClasses } from "../ui/Button";
import { a11yViolations } from "../test/axe";
import type { Provider } from "../protocol";
import { applyEvent, cancellable, SignInProvider, useSignIn, type Phase } from "./SignIn";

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
/** The words appear in the dialog and again in its one live region (for a screen reader), so a visible text is the first match. */
const findText = async (text: string) => (await screen.findAllByText(text))[0]!;
async function openDevice(u: ReturnType<typeof userEvent.setup>, source?: "settings" | "chat") {
  await u.click(screen.getByRole("button", { name: "Opener" }));
  await screen.findByRole("dialog");
  void source;
  act(() => host.push({ type: "device", code: CODE }));
  await findText(CODE);
}

beforeEach(async () => {
  onSignedIn.mockReset();
  await i18n.changeLanguage("en");
});
afterEach(() => { cleanup(); host.uninstall(); });

describe("applyEvent", () => {
  const cases: [Phase, Parameters<typeof applyEvent>[1], Phase][] = [
    [{ kind: "starting" }, { type: "device", code: CODE }, { kind: "device", code: CODE, waiting: false }],
    [{ kind: "device", code: CODE, waiting: false }, { type: "waiting" }, { kind: "device", code: CODE, waiting: true }],
    [{ kind: "device", code: CODE, waiting: true }, { type: "authorized" }, { kind: "finishing" }],
    [{ kind: "finishing" }, { type: "complete" }, { kind: "success" }],
    // Before approval a failure is "nothing was saved"; after it, that is never said.
    [{ kind: "device", code: CODE, waiting: true }, { type: "failed", reason: "timed_out", retryable: true }, { kind: "failed", reason: "timed_out", retryable: true, nothingSaved: true }],
    [{ kind: "finishing" }, { type: "failed", reason: "store", retryable: true }, { kind: "failed", reason: "store", retryable: true, nothingSaved: false }],
    [{ kind: "device", code: CODE, waiting: true }, { type: "failed", reason: "maybe_saved", retryable: true }, { kind: "failed", reason: "maybe_saved", retryable: true, nothingSaved: false }],
    [{ kind: "finishing" }, { type: "device", code: "NEW-CODE" }, { kind: "finishing" }],
    [{ kind: "success" }, { type: "failed", reason: "other", retryable: true }, { kind: "success" }],
    [{ kind: "failed", reason: "other", retryable: true, nothingSaved: true }, { type: "complete" }, { kind: "failed", reason: "other", retryable: true, nothingSaved: true }],
  ];
  it.each(cases)("%j + %j", (from, event, to) => expect(applyEvent(from, event)).toEqual(to));

  it("can be stopped only before the approval", () => {
    expect(cancellable({ kind: "starting" })).toBe(true);
    expect(cancellable({ kind: "device", code: CODE, waiting: false })).toBe(true);
    for (const phase of [{ kind: "finishing" }, { kind: "success" }, { kind: "failed", reason: "other", retryable: true, nothingSaved: true }, { kind: "terminal" }] as Phase[]) expect(cancellable(phase)).toBe(false);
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
    expect(within(box).getAllByText("Signing in…").length).toBeGreaterThan(0);
    expect(within(box).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByTestId("state").textContent).toBe("true|chatgpt|-|0");
    expect(host.calls.find((c) => c.action === "start")).toEqual({ action: "start", provider: "chatgpt" });

    act(() => host.push({ type: "device", code: CODE }));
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
    expect(await findText("Almost done. Saving your sign-in…")).toBeInTheDocument();
    act(() => host.push({ type: "complete" }, true));
    expect(await findText("You’re signed in to ChatGPT.")).toBeInTheDocument();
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
    expect(await findText("You’re signed in to ChatGPT. Send your message again.")).toBeInTheDocument();
  });

  it("a Thai page gets Thai words and the dash is spelled in Thai", async () => {
    await i18n.changeLanguage("th");
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await screen.findByRole("dialog", { name: "เข้าสู่ระบบ ChatGPT" });
    act(() => host.push({ type: "device", code: CODE }));
    await findText(CODE);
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
    await findText("Almost done. Saving your sign-in…");
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Use Terminal instead" })).toBeNull();
    await u.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(host.count("cancel")).toBe(0);
    // It ends by itself.
    act(() => host.push({ type: "complete" }, true));
    expect(await findText("You’re signed in to ChatGPT.")).toBeInTheDocument();
  });

  it("a Cancel that comes too late (approved a moment ago) leaves the dialog open and it carries on", async () => {
    const u = await mount({ cancel: "too_late" });
    await openDevice(u);
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(host.count("cancel")).toBe(1));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    act(() => host.push({ type: "authorized" }));
    expect(await findText("Almost done. Saving your sign-in…")).toBeInTheDocument();
  });

  it("Esc closes a finished sign-in (a failure), without asking the host to cancel anything", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "timed_out", retryable: true }, true));
    await screen.findByRole("heading", { name: "Couldn’t sign in" });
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
    maybe_saved: "We couldn’t confirm that your sign-in was saved. Close this and check the list of AI services. If it isn’t there, try again.",
    other: "Something went wrong.",
  };
  // A final `service` failure has no Try again, so it must not say "try again in a moment" (#543); with Try again it keeps the old words.
  const FINAL_SERVICE = "Something about the sign-in page or service looked wrong, so the sign-in was stopped. Use Terminal instead.";
  it.each(LOGIN_REASONS.filter((r) => r !== "cancelled" && r !== "maybe_saved"))("shows the fixed words for %s, then that nothing was saved", async (reason) => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason, retryable: false }, true));
    await screen.findByRole("heading", { name: "Couldn’t sign in" });
    expect(within(dialog()).getByText(reason === "service" ? FINAL_SERVICE : REASON_WORDS[reason])).toBeInTheDocument();
    expect(within(dialog()).getByText("Nothing was saved.")).toBeInTheDocument();
    expect(within(dialog()).getByRole("heading", { name: "Couldn’t sign in" })).toBeInTheDocument();
  });

  it("a final service failure (no Try again) never says to try again in a moment; a retryable one still does", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "service", retryable: true }, true));
    expect(await findText(REASON_WORDS.service)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(host.count("start")).toBe(2));
    act(() => host.push({ type: "device", code: "NEXT-CODE" }));
    await findText("NEXT-CODE");
    act(() => host.push({ type: "failed", reason: "service", retryable: false }, true));
    expect(await findText(FINAL_SERVICE)).toBeInTheDocument();
    expect(dialog().textContent).not.toMatch(/try again/i);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  });

  it("the final service words are in every language, and none says to try again in a moment", () => {
    for (const bundle of [en, th, ja, zh]) {
      const words = (bundle as Record<string, string>)["ai.login.failed.service_final"]!;
      expect(words, "missing").toBeTruthy();
      expect(words).not.toBe((bundle as Record<string, string>)["ai.login.failed.service"]);
      expect(words.toLowerCase()).not.toContain("bridge");
    }
    expect(en["ai.login.failed.service_final"]).not.toMatch(/try again/i);
  });

  it("a retryable failure offers Try again, which starts a new sign-in; a final one only Close", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "network", retryable: true }, true));
    await screen.findByRole("heading", { name: "Couldn’t sign in" });
    expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();
    await u.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(host.count("start")).toBe(2));
    act(() => host.push({ type: "device", code: "NEXT-CODE" }));
    expect(await findText("NEXT-CODE")).toBeInTheDocument();
    act(() => host.push({ type: "failed", reason: "config_invalid", retryable: false }, true));
    await screen.findByRole("heading", { name: "Couldn’t sign in" });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await u.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an event the page does not know ends as a plain failure, not a silent success", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "from_the_future", retryable: true }, true));
    expect(await findText("Something went wrong.")).toBeInTheDocument();
    expect(screen.queryByText("You’re signed in to ChatGPT.")).toBeNull();
  });

  it("a host that no longer knows the sign-in is a failure", async () => {
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await screen.findByRole("dialog");
    host.invoke.mockImplementation(async (_c, args) => (args?.request?.action === "next" ? { outcome: "unknown" } : { outcome: "other" }));
    act(() => host.push({ type: "waiting" }));
    // The login cannot be followed any more and the page cannot say it stopped: it is not "nothing was saved".
    expect(await findText("We couldn’t confirm that your sign-in was saved. Close this and check the list of AI services. If it isn’t there, try again.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing was saved.")).toBeNull();
  });

  it("after a reload the other sign-in has no id: Cancel the other sign-in stops it on the host and starts a fresh one (#543)", async () => {
    const u = await mount({ runningElsewhere: true });
    await u.click(screen.getByRole("button", { name: "Opener" }));
    expect(await findText("Another sign-in is still open. Finish or cancel it, then try again.")).toBeInTheDocument();
    // Nothing is cancelled on its own: only the click does it.
    expect(host.count("cancel_open")).toBe(0);
    expect(host.count("start")).toBe(1);
    const replace = screen.getByRole("button", { name: "Cancel the other sign-in and start again" });
    // Try again stays the first, focused choice; the host-side cancel is a deliberate click.
    expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();
    await u.click(replace);
    await waitFor(() => expect(host.count("start")).toBe(2));
    expect(host.calls.filter((c) => c.action === "cancel_open")).toEqual([{ action: "cancel_open", provider: "chatgpt" }]);
    // The fresh sign-in runs like any other.
    act(() => host.push({ type: "device", code: "FRESH-CODE" }));
    expect(await findText("FRESH-CODE")).toBeInTheDocument();
    expect(screen.queryByText("Another sign-in is still open. Finish or cancel it, then try again.")).toBeNull();
  });

  const BUSY = "Another sign-in is still open. Finish or cancel it, then try again.";
  const REPLACE = "Cancel the other sign-in and start again";
  it("a sign-in of ANOTHER service is open: no cancel button (the host would refuse), a fixed line says what to do, and nothing is sent", async () => {
    const u = await mount({ runningElsewhere: "grok" });
    await u.click(screen.getByRole("button", { name: "Opener" }));
    expect(await findText("A sign-in for another service is still open. Wait about a minute and try again, or finish it in your browser.")).toBeInTheDocument();
    expect(screen.queryByText(BUSY)).toBeNull();
    expect(screen.queryByRole("button", { name: REPLACE })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(host.count("cancel_open")).toBe(0);
  });

  it("the host's busy reply is a yes or no: a reply without a clear yes is treated as another service", async () => {
    const u = await mount();
    host.invoke.mockImplementation(async (_c, args) => (args?.request?.action === "start" ? ({ outcome: "busy", same_service: "chatgpt" } as never) : { outcome: "other" }));
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await findText("A sign-in for another service is still open. Wait about a minute and try again, or finish it in your browser.");
    expect(screen.queryByRole("button", { name: REPLACE })).toBeNull();
  });

  it("while the host stops the other sign-in the dialog says so in its live region and the button is disabled", async () => {
    const u = await mount({ runningElsewhere: true });
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await findText(BUSY);
    const base = host.invoke.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host.invoke.mockImplementation(async (command, args) => {
      if (args?.request?.action === "cancel_open") await gate;
      return base(command, args as never);
    });
    await u.click(screen.getByRole("button", { name: REPLACE }));
    expect(await findText("Stopping the other sign-in…")).toBeInTheDocument();
    expect(document.querySelector("[data-sign-in-live]")!.textContent).toBe("Stopping the other sign-in…");
    expect(screen.getByRole("button", { name: REPLACE })).toHaveAttribute("aria-disabled", "true");
    expect(host.count("start")).toBe(1);
    await act(async () => { release(); });
    await waitFor(() => expect(host.count("start")).toBe(2));
    expect(screen.queryByText("Stopping the other sign-in…")).toBeNull();
  });

  it.each([
    ["unknown", "That sign-in isn’t running any more. Try again.", false],
    ["too_late", "The other sign-in is already saving. Wait a moment, then try again.", false],
    ["refused", "Couldn’t stop the other sign-in. Wait about a minute and try again.", true],
  ] as const)("a %s answer to the cancel says so in a fixed line and does not restart or loop", async (answer, words, again) => {
    const u = await mount({ runningElsewhere: true, cancelOpen: answer });
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await findText(BUSY);
    await u.click(screen.getByRole("button", { name: REPLACE }));
    expect(await findText(words)).toBeInTheDocument();
    expect(host.count("start")).toBe(1);
    expect(host.count("cancel_open")).toBe(1);
    // Only a failed cancel can be asked again; nothing left to cancel (or already saving) hides the button.
    expect(screen.queryByRole("button", { name: REPLACE }) !== null).toBe(again);
    // The button the person pressed is gone only when nothing is left to cancel: focus must not fall out of the dialog.
    if (!again) expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it.each([
    ["unknown", "That sign-in isn’t running any more. Try again."],
    ["too_late", "The other sign-in is already saving. Wait a moment, then try again."],
    ["refused", "Couldn’t stop the other sign-in. Wait about a minute and try again."],
  ] as const)("a %s answer is announced alone, without reading the busy sentence again (#545)", async (answer, words) => {
    const u = await mount({ runningElsewhere: true, cancelOpen: answer });
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await findText(BUSY);
    await u.click(screen.getByRole("button", { name: REPLACE }));
    await findText(words);
    expect(document.querySelector("[data-sign-in-live]")!.textContent).toBe(words);
  });

  it.each([
    ["unknown", "That sign-in isn’t running any more. Try again."],
    ["too_late", "The other sign-in is already saving. Wait a moment, then try again."],
  ] as const)("a %s answer replaces the busy line instead of stacking under it (#545)", async (answer, words) => {
    const u = await mount({ runningElsewhere: true, cancelOpen: answer });
    await u.click(screen.getByRole("button", { name: "Opener" }));
    await findText(BUSY);
    await u.click(screen.getByRole("button", { name: REPLACE }));
    await findText(words);
    expect(within(dialog()).queryByText(BUSY)).toBeNull();
    expect(dialog().textContent).not.toContain("Finish or cancel it");
  });

  it("a final service failure shows the Terminal command with Copy, like the other Terminal fallback (#545)", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "service", retryable: false }, true));
    expect(await findText(FINAL_SERVICE)).toBeInTheDocument();
    expect(within(dialog()).getByText("chela login codex")).toBeInTheDocument();
    expect(within(dialog()).getByRole("button", { name: /copy/i })).toBeInTheDocument();
    // A retryable service failure keeps Try again and does not show the command.
  });

  it("a retryable service failure does not show the Terminal command (#545)", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "service", retryable: true }, true));
    await findText(REASON_WORDS.service);
    expect(within(dialog()).queryByText("chela login codex")).toBeNull();
  });

  it("only a busy end offers the host-side cancel", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "failed", reason: "network", retryable: true }, true));
    await screen.findByRole("heading", { name: "Couldn’t sign in" });
    expect(screen.queryByRole("button", { name: "Cancel the other sign-in and start again" })).toBeNull();
  });

  it("a host that refuses to start (another sign-in is running) is a failure with Try again", async () => {
    const u = await mount();
    host.invoke.mockImplementation(async (_c, args) => (args?.request?.action === "start" ? { outcome: "busy", same_service: true } : { outcome: "other" }));
    await u.click(screen.getByRole("button", { name: "Opener" }));
    expect(await findText("Another sign-in is still open. Finish or cancel it, then try again.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing was saved.")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("Use Terminal instead", () => {
  it("stops the login and shows the command, and the dialog stays open until Close", async () => {
    const u = await mount();
    await openDevice(u);
    await u.click(screen.getByRole("button", { name: "Use Terminal instead" }));
    expect(await findText("chela login codex")).toBeInTheDocument();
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
    act(() => host.push({ type: "device", code: CODE }));
    await u.click(await screen.findByRole("button", { name: "Use Terminal instead" }));
    expect(await findText("chela login grok")).toBeInTheDocument();
  });

  it("is not offered once chela is storing the login", async () => {
    const u = await mount({ cancel: "too_late" });
    await openDevice(u);
    act(() => host.push({ type: "authorized" }));
    await findText("Almost done. Saving your sign-in…");
    expect(screen.queryByRole("button", { name: "Use Terminal instead" })).toBeNull();
  });
});

describe("when the page cannot be sure (the login may have been saved)", () => {
  const SAVED = "We couldn’t confirm that your sign-in was saved. Close this and check the list of AI services. If it isn’t there, try again.";

  it("a Cancel the host answers after the login already succeeded changes nothing: it is success, never cancelled", async () => {
    const u = await mount({ cancel: "unknown" });
    await openDevice(u);
    // The host answers the cancel only after the events that follow it: approved, stored, and the session handed over.
    const release = host.holdCancel();
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(host.count("cancel")).toBe(1));
    act(() => host.push({ type: "authorized" }));
    act(() => host.push({ type: "complete" }, true));
    expect(await findText("You’re signed in to ChatGPT.")).toBeInTheDocument();
    release();
    await act(async () => {});
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByText(/cancelled/i)).toBeNull();
    await u.click(screen.getByRole("button", { name: "Done" }));
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    // Signed in, not cancelled: the list reads the status again.
    expect(screen.getByTestId("state").textContent).toBe("true|-|-|1");
  });

  it("the same for Esc, and an `unknown` answer alone is not a cancel", async () => {
    const u = await mount({ cancel: "unknown" });
    await openDevice(u);
    await u.keyboard("{Escape}");
    await waitFor(() => expect(host.count("cancel")).toBe(1));
    await act(async () => {});
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("state").textContent).toBe("true|chatgpt|-|0");
  });

  it("a poll that fails is tried once more, then the host's login is stopped first: only a confirmed stop says nothing was saved", async () => {
    const u = await mount();
    await openDevice(u);
    host.invoke.mockImplementation(async (_c, args) => {
      const action = args?.request?.action;
      if (action === "next") throw new Error("lost");
      return action === "cancel" ? { outcome: "cancelled" } : { outcome: "other" };
    });
    act(() => host.push({ type: "waiting" }));
    expect(await findText("Something went wrong.")).toBeInTheDocument();
    expect(within(dialog()).getByText("Nothing was saved.")).toBeInTheDocument();
    expect(host.invoke.mock.calls.filter(([, a]) => (a as { request?: { action?: string } } | undefined)?.request?.action === "next").length).toBeGreaterThanOrEqual(2);
    expect(host.invoke.mock.calls.some(([, a]) => (a as { request?: { action?: string } } | undefined)?.request?.action === "cancel")).toBe(true);
  });

  it("a poll that fails while the host cannot confirm a stop says the login may have been saved, and the list is read again", async () => {
    const u = await mount();
    await openDevice(u);
    host.invoke.mockImplementation(async (_c, args) => {
      const action = args?.request?.action;
      if (action === "next") throw new Error("lost");
      return action === "cancel" ? { outcome: "too_late" } : { outcome: "other" };
    });
    act(() => host.push({ type: "waiting" }));
    expect(await findText(SAVED)).toBeInTheDocument();
    expect(screen.queryByText("Nothing was saved.")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    // The list that shows the status is told to read it again, without waiting for Close.
    expect(screen.getByTestId("state").textContent).toBe("true|chatgpt|-|1");
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("the host's own maybe-saved end, and any failure after approval, never says nothing was saved", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "authorized" }));
    act(() => host.push({ type: "failed", reason: "maybe_saved", retryable: true }, true));
    expect(await findText(SAVED)).toBeInTheDocument();
    expect(screen.queryByText("Nothing was saved.")).toBeNull();
    // #543: the next step is to look at the list, so Close is the main button and has focus; Try again is still offered, but quietly.
    const close = screen.getByRole("button", { name: "Close" });
    const again = screen.getByRole("button", { name: "Try again" });
    expect(close).toHaveFocus();
    expect(close.className).toBe(buttonClasses({ variant: "primary" }));
    expect(again.className).toBe(buttonClasses({ variant: "secondary" }));
    await u.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("state").textContent).toBe("true|-|-|1");
  });

  it("a failure chela reports after approval (it could not store) does not say nothing was saved either", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "authorized" }));
    act(() => host.push({ type: "failed", reason: "store", retryable: true }, true));
    expect(await findText("chela couldn’t save your sign-in on this computer.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing was saved.")).toBeNull();
  });

  it("the host ending the login after approval with no result is maybe saved, not a plain failure", async () => {
    const u = await mount();
    await openDevice(u);
    act(() => host.push({ type: "authorized" }, true));
    expect(await findText(SAVED)).toBeInTheDocument();
  });
});

describe("small things", () => {
  it("a Copy that fails says so and keeps the code on screen", async () => {
    const u = await mount();
    await openDevice(u);
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
    await u.click(screen.getByRole("button", { name: "Copy code" }));
    expect(await screen.findByRole("button", { name: "Couldn’t copy. Select the code and copy it yourself." })).toBeInTheDocument();
    expect(screen.getByText(CODE)).toBeInTheDocument();
  });

  it("one live region is there from the start and its words change with the step", async () => {
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    const box = await screen.findByRole("dialog");
    const live = box.querySelector("[data-sign-in-live]")!;
    expect(live).toHaveAttribute("role", "status");
    expect(live).toHaveAttribute("aria-live", "polite");
    await waitFor(() => expect(live.textContent).toBe("Signing in…"));
    act(() => host.push({ type: "device", code: CODE }));
    await waitFor(() => expect(live.textContent).toBe("Your code is W, D, J, B, dash, M, J, H, T. Enter it on the sign-in page."));
    act(() => host.push({ type: "authorized" }));
    await waitFor(() => expect(live.textContent).toBe("Almost done. Saving your sign-in…"));
    act(() => host.push({ type: "complete" }, true));
    await waitFor(() => expect(live.textContent).toBe("You’re signed in to ChatGPT."));
    // The same element all along, and the only status region in the dialog.
    expect(box.querySelector("[data-sign-in-live]")).toBe(live);
    expect(box.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(1);
  });

  it("Cancel is the last button and the row is right-aligned, like the mockup", async () => {
    const u = await mount();
    await openDevice(u);
    const buttons = within(dialog()).getAllByRole("button").map((b) => b.textContent);
    expect(buttons.at(-1)).toBe("Cancel");
    expect(buttons[0]).toMatch(/Open sign-in page/);
  });
});

describe("a11y and wording", () => {
  it("has no axe violations in any state, and a labelled modal dialog", async () => {
    const u = await mount();
    await u.click(screen.getByRole("button", { name: "Opener" }));
    const states: (() => void)[] = [
      () => {},
      () => host.push({ type: "device", code: CODE }),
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
    expect(keys.length).toBeGreaterThanOrEqual(36);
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
    expect<LoginProvider[]>(["chatgpt", "grok"]).toHaveLength(2);
  });
});
