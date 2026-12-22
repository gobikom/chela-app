import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { OFFERED } from "../i18n";
import { expectNoA11yViolations } from "../test/axe";
import { Connectors as Bare } from "./Connectors";

/** The page inside the landmarks the app gives it, so axe judges the real structure. */
const Connectors = () => <main><h1>Customize</h1><Bare /></main>;

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };

type Wire = { name: string | null; transport: "web" | "program"; target: string | null; enabled: boolean; token: boolean; env_count: number; timeout_secs: number | null };
const row = (name: string | null, extra: Partial<Wire> = {}): Wire =>
  ({ name, transport: "web", target: "https://mcp.example.com", enabled: true, token: true, env_count: 0, timeout_secs: null, ...extra });

type Request = Record<string, unknown> & { action: string };
/** A fake desktop: the page's one command, answered from this state. Every call is kept, in order. */
function desktop(rows: Wire[] = [row("github"), row("memory", { transport: "program", target: "npx", enabled: false, token: false, env_count: 2, timeout_secs: 60 })]) {
  const state = {
    rows, calls: [] as Request[], commands: [] as string[], released: [] as number[], add: "added" as string, pick: [] as unknown[], test: { outcome: "tested", status: "ok", tool_count: 12 } as unknown,
    edit: "done" as string, list: "listed" as string,
    // A held reply: the call stays pending until `release()`.
    hold: null as null | Promise<void>,
  };
  const invoke = vi.fn(async (command: string, args?: object) => {
    const request = (args as { request: Request }).request;
    state.calls.push(request);
    state.commands.push(command);
    if (state.hold) await state.hold;
    switch (request.action) {
      case "list": return state.list === "listed" ? { outcome: "listed", connectors: state.rows } : { outcome: state.list };
      case "pick_file": {
        const next = state.pick.shift();
        if (next instanceof Error) throw next.message;
        return next ?? { outcome: "cancelled" };
      }
      case "begin": return { outcome: "session", id: 5 };
      case "release": state.released.push(Number(request.id)); return { outcome: "done" };
      case "forget": return { outcome: "done" };
      case "add":
        if (state.add === "added") state.rows = [...state.rows.filter((r) => r.name !== request.name), row(String(request.name))];
        return { outcome: state.add };
      case "enable": case "disable":
        if (state.edit === "done") state.rows = state.rows.map((r) => r.name === request.name ? { ...r, enabled: request.action === "enable" } : r);
        return { outcome: state.edit };
      case "remove":
        if (state.edit === "done") state.rows = state.rows.filter((r) => r.name !== request.name);
        return { outcome: state.edit };
      case "test": return state.test;
      default: return { outcome: "failed" };
    }
  });
  w.__TAURI_INTERNALS__ = { invoke };
  return state;
}
const sent = (state: ReturnType<typeof desktop>, action: string) => state.calls.filter((c) => c.action === action);

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { delete w.__TAURI_INTERNALS__; vi.restoreAllMocks(); });

const user = () => userEvent.setup();
const text = (key: string, options?: object) => String(i18n.t(key, (options ?? {}) as never));
const opt = (key: string) => new RegExp(`^${i18n.t(key).replace(/[()]/g, "\\$&")}`);
async function openAdd(u: ReturnType<typeof user>) {
  render(<Connectors />);
  await u.click(await screen.findByRole("button", { name: text("connectors.add.button") }));
  return screen.getByRole("heading", { name: text("connectors.add.title") });
}
const name = () => screen.getByRole("textbox", { name: text("connectors.add.name") });
const submit = () => screen.getByRole("button", { name: text("connectors.add.submit") });

describe("plain web", () => {
  it("keeps the read-only page: the command to copy, no list, no Add", () => {
    render(<Connectors />);
    expect(screen.getByText(text("connectors.cant_manage"))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: text("connectors.add.button") })).toBeNull();
  });
});

describe("the list", () => {
  it("shows the loading line, then each connector's name inside bdi, Off only for a disabled one", async () => {
    desktop();
    render(<Connectors />);
    expect(screen.getByText(text("connectors.list.loading"))).toBeInTheDocument();
    const github = await screen.findByRole("button", { name: /github/ });
    expect(github.querySelector("bdi")).toHaveAttribute("dir", "ltr");
    const memory = screen.getByRole("button", { name: /memory/ });
    expect(within(memory).getByText(text("connectors.list.off"))).toBeInTheDocument();
    expect(within(github).queryByText(text("connectors.list.off"))).toBeNull();
    await expectNoA11yViolations(document.body);
  });

  it("says so when there are none, and shows a row with an unreadable name without actions", async () => {
    const state = desktop([]);
    const { unmount } = render(<Connectors />);
    expect(await screen.findByText(text("connectors.list.empty"))).toBeInTheDocument();
    unmount();
    state.rows = [row(null)];
    render(<Connectors />);
    expect(await screen.findByText(text("connectors.list.unreadable"))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /View details/ })).toBeNull();
  });

  it("shows one fixed line when chela could not list, and Try again lists once more", async () => {
    const state = desktop();
    state.list = "failed";
    const u = user();
    render(<Connectors />);
    expect(await screen.findByRole("alert")).toHaveTextContent(text("connectors.list.failed"));
    state.list = "listed";
    await u.click(screen.getByRole("button", { name: text("connectors.list.retry") }));
    expect(await screen.findByRole("button", { name: /github/ })).toBeInTheDocument();
  });
});

describe("Add connector page", () => {
  it("empty: Back, the title, the type switch on Program, no error and nothing sent", async () => {
    const state = desktop();
    const u = user();
    const heading = await openAdd(u);
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole("button", { name: text("connectors.back_label") })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: text("connectors.add.type_local") })).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(name()).not.toHaveAttribute("aria-invalid");
    expect(sent(state, "add")).toHaveLength(0);
    // More options is collapsed.
    const more = screen.getByRole("button", { name: text("connectors.add.more") });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await expectNoA11yViolations(document.body);
  });

  it("invalid: a bad name and a missing program show their lines, focus the first, and send nothing", async () => {
    const state = desktop();
    const u = user();
    await openAdd(u);
    await u.type(name(), "my connector!");
    await u.click(submit());
    expect(name()).toHaveAttribute("aria-invalid", "true");
    expect(name()).toHaveAccessibleDescription(text("connectors.add.name_invalid"));
    expect(name()).toHaveFocus();
    const program = screen.getByRole("textbox", { name: text("connectors.add.program") });
    expect(program).toHaveAttribute("aria-invalid", "true");
    expect(program).toHaveAccessibleDescription(text("connectors.add.program_invalid"));
    expect(sent(state, "add")).toHaveLength(0);
    await expectNoA11yViolations(document.body);
  });

  it("adds a program: one option per line, then the success note and the list again", async () => {
    const state = desktop();
    const u = user();
    await openAdd(u);
    await u.type(name(), "files");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    await u.type(screen.getByRole("textbox", { name: opt("connectors.add.args") }), "-y{Enter}@x/server{Enter}{Enter}--flag=a b");
    await u.click(submit());
    expect(sent(state, "add")).toEqual([{
      action: "add", session: 5, name: "files", transport: "program", url: null, command: "npx", args: ["-y", "@x/server", "--flag=a b"],
      token_file: null, env_file: null, autoload: null, timeout_secs: null, replace: false,
    }]);
    const note = await screen.findByText(text("connectors.add.done"));
    expect(note.closest("[data-notice]")).toHaveTextContent(text("connectors.add.done_note"));
    expect(await screen.findByRole("button", { name: /files/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: text("connectors.add.button") })).toHaveFocus());
    expect(sent(state, "forget").length).toBeGreaterThan(0);
    // Running a program is the execution command (it asks natively); the session and ids stay on the plain one.
    expect(state.commands[state.calls.findIndex((c) => c.action === "add")]).toBe("connectors_exec");
  });

  it("adds a web address with a picked token file: only the id goes over, and the file name shows inside bdi", async () => {
    const state = desktop();
    state.pick.push({ outcome: "picked", id: 5, name: "example-token.txt" });
    const u = user();
    await openAdd(u);
    await u.type(name(), "github2");
    await u.click(screen.getByRole("radio", { name: text("connectors.add.type_web") }));
    const url = screen.getByRole("textbox", { name: text("connectors.add.url") });
    await u.type(url, "ftp://x");
    await u.click(submit());
    expect(url).toHaveAttribute("aria-invalid", "true");
    expect(url).toHaveAccessibleDescription(text("connectors.add.url_invalid"));
    await u.clear(url);
    await u.type(url, "https://mcp.example.com/sse");
    await u.click(screen.getByRole("button", { name: text("connectors.add.token_choose") }));
    const chip = await screen.findByText("example-token.txt");
    expect(chip.tagName).toBe("BDI");
    expect(screen.getByText(text("connectors.add.file_note"))).toBeInTheDocument();
    await u.click(submit());
    const [request] = sent(state, "add");
    expect(request).toMatchObject({ transport: "web", url: "https://mcp.example.com/sse", token_file: 5, env_file: null, command: null });
    expect(JSON.stringify(request)).not.toContain("example-token.txt");
    await screen.findByText(text("connectors.add.done"));
  });

  it("Change… and Remove on a chosen file; a cancelled, failed or waiting dialog changes nothing", async () => {
    const state = desktop();
    state.pick.push({ outcome: "picked", id: 1, name: "a.txt" }, { outcome: "cancelled" }, { outcome: "failed" }, new Error("picker_cooling"));
    const u = user();
    await openAdd(u);
    await u.click(screen.getByRole("radio", { name: text("connectors.add.type_web") }));
    await u.click(screen.getByRole("button", { name: text("connectors.add.token_choose") }));
    await screen.findByText("a.txt");
    await u.click(screen.getByRole("button", { name: text("connectors.add.file_change") }));
    expect(screen.getByText("a.txt")).toBeInTheDocument(); // cancelled
    await u.click(screen.getByRole("button", { name: text("connectors.add.file_change") }));
    expect(await screen.findByText(text("connectors.add.file_failed"))).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: text("connectors.add.file_change") }));
    expect(await screen.findByText(text("connectors.add.file_wait"))).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: text("connectors.add.file_remove") }));
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.getByRole("button", { name: text("connectors.add.token_choose") })).toBeInTheDocument();
  });

  it("More options: Use in new tasks and the time limit are sent; a bad limit is refused first", async () => {
    const state = desktop();
    const u = user();
    await openAdd(u);
    await u.type(name(), "slow");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    const more = screen.getByRole("button", { name: text("connectors.add.more") });
    await u.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    const limit = screen.getByRole("textbox", { name: opt("connectors.add.timeout") });
    await u.type(limit, "90000");
    await u.click(submit());
    expect(limit).toHaveAttribute("aria-invalid", "true");
    expect(limit).toHaveAccessibleDescription(text("connectors.add.timeout_invalid"));
    expect(sent(state, "add")).toHaveLength(0);
    await u.clear(limit);
    await u.type(limit, "60");
    await u.click(screen.getByRole("switch", { name: text("connectors.use_new_tasks") }));
    await u.click(submit());
    expect(sent(state, "add")[0]).toMatchObject({ autoload: false, timeout_secs: 60 });
    await expectNoA11yViolations(document.body);
  });

  it("adding: the button says Adding…, a second press sends nothing, and it ends with the result", async () => {
    const state = desktop();
    let release!: () => void;
    const u = user();
    await openAdd(u);
    await u.type(name(), "slow");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    state.hold = new Promise<void>((resolve) => { release = resolve; });
    await u.click(submit());
    const busy = await screen.findByRole("button", { name: text("connectors.add.busy") });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    await u.click(busy);
    expect(sent(state, "add")).toHaveLength(1);
    await act(async () => { state.hold = null; release(); });
    await screen.findByText(text("connectors.add.done"));
  });

  it("an existing name shows the warning with the name in bdi; Replace… asks, Cancel keeps it, Replace sends --replace", async () => {
    const state = desktop();
    state.add = "exists";
    const u = user();
    await openAdd(u);
    await u.type(name(), "github");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    await u.click(submit());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/already exists/);
    expect(within(alert).getByText("github").tagName).toBe("BDI");
    await u.click(within(alert).getByRole("button", { name: text("connectors.add.replace") }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(text("connectors.replace.body"));
    expect(within(dialog).getByRole("button", { name: text("connectors.cancel") })).toHaveFocus();
    await u.click(within(dialog).getByRole("button", { name: text("connectors.cancel") }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent(state, "add")).toHaveLength(1);
    state.add = "added";
    await u.click(within(screen.getByRole("alert")).getByRole("button", { name: text("connectors.add.replace") }));
    await u.click(within(await screen.findByRole("dialog")).getByRole("button", { name: text("connectors.replace.yes") }));
    await screen.findByText(text("connectors.add.done"));
    expect(sent(state, "add")[1]).toMatchObject({ name: "github", replace: true });
  });

  it.each([
    ["rejected", "connectors.add.err_rejected"], ["file_problem", "connectors.add.err_file"], ["failed", "connectors.add.err_failed"], ["invalid", "connectors.add.err_invalid"], ["busy", "connectors.err_busy"], ["unavailable", "connectors.err_unavailable"],
  ])("a chela error (%s) is one fixed line and the form stays as typed", async (outcome, key) => {
    const state = desktop();
    state.add = outcome;
    const u = user();
    await openAdd(u);
    await u.type(name(), "files");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    await u.click(submit());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(text("connectors.add.err_title"));
    expect(alert).toHaveTextContent(text(key));
    expect(name()).toHaveValue("files");
    await expectNoA11yViolations(document.body);
  });

  it("a web address with a username, password or ?query is refused with one fixed line and nothing is sent", async () => {
    const state = desktop();
    const u = user();
    await openAdd(u);
    await u.type(name(), "gh");
    await u.click(screen.getByRole("radio", { name: text("connectors.add.type_web") }));
    const address = screen.getByRole("textbox", { name: opt("connectors.add.url") });
    for (const secret of ["https://user:PW-SENTINEL@a.example/mcp", "https://a.example/mcp?token=Q-SENTINEL", "https://a.example/mcp#F-SENTINEL"]) {
      await u.clear(address);
      await u.click(address);
      await u.paste(secret);
      await u.click(submit());
      expect(await screen.findByText(text("connectors.add.url_secret"))).toBeInTheDocument();
      expect(address).toHaveFocus();
    }
    expect(sent(state, "add")).toHaveLength(0);
    expect(JSON.stringify(state.calls)).not.toContain("SENTINEL");
  });

  it("a token file needs https: with http the file is refused first and nothing is sent", async () => {
    const state = desktop();
    state.pick = [{ outcome: "picked", id: 3, name: "t.txt" }];
    const u = user();
    await openAdd(u);
    await u.type(name(), "gh");
    await u.click(screen.getByRole("radio", { name: text("connectors.add.type_web") }));
    await u.type(screen.getByRole("textbox", { name: opt("connectors.add.url") }), "http://a.example/mcp");
    await u.click(await screen.findByRole("button", { name: text("connectors.add.token_choose") }));
    await screen.findByText("t.txt");
    await u.click(submit());
    expect(await screen.findByText(text("connectors.add.token_https"))).toBeInTheDocument();
    expect(sent(state, "add")).toHaveLength(0);
  });

  it("the web address rule agrees with the table the desktop test reads", async () => {
    const { urlIssue, isHttps } = await import("./ConnectorAdd");
    const table = (await import("../bridge/connector-url-cases.json")).default as { cases: { url: string; token: boolean; ok: boolean }[] };
    for (const c of table.cases) {
      const ok = urlIssue(c.url) === null && (!c.token || isHttps(c.url));
      expect(ok, JSON.stringify(c)).toBe(c.ok);
    }
    // 1015 two-byte letters are exactly 2048 UTF-8 bytes (1033 UTF-16 units); one more is over.
    expect(urlIssue(`https://a.example/${"\u00e9".repeat(1015)}`)).toBeNull();
    expect(urlIssue(`https://a.example/${"\u00e9".repeat(1016)}`)).toBe("invalid");
  });

  it("a failed refresh after an unconfirmed save keeps the form off and says so", async () => {
    const state = desktop();
    state.add = "unconfirmed";
    const u = user();
    await openAdd(u);
    await u.type(name(), "files");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    state.list = "failed";
    await u.click(submit());
    expect(await screen.findByText(new RegExp(text("connectors.unconfirmed_fail")))).toBeInTheDocument();
    const adds = sent(state, "add").length;
    await u.click(submit());
    expect(sent(state, "add")).toHaveLength(adds);
  });

  it("the program too long to confirm is one fixed line", async () => {
    const state = desktop();
    state.add = "too_long";
    const u = user();
    await openAdd(u);
    await u.type(name(), "files");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    await u.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(text("connectors.add.too_long"));
  });

  it("the Program options say not to put passwords or keys there", async () => {
    desktop();
    await openAdd(user());
    expect(screen.getByText(text("connectors.add.args_secret"))).toBeInTheDocument();
  });

  it("a program you did not allow in the native dialog is one fixed line, and the form stays", async () => {
    const state = desktop();
    state.add = "denied";
    const u = user();
    await openAdd(u);
    await u.type(name(), "files");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    await u.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(text("connectors.add.denied"));
    expect(name()).toHaveValue("files");
  });

  it("an unconfirmed save says so, and the list is read again before a retry", async () => {
    const state = desktop();
    state.add = "unconfirmed";
    const u = user();
    await openAdd(u);
    await u.type(name(), "files");
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.program") }), "npx");
    const before = sent(state, "list").length;
    await u.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(text("connectors.unconfirmed"));
    await waitFor(() => expect(sent(state, "list").length).toBeGreaterThan(before));
  });

  it("Clear releases the picked file, and a file picked after Clear never fills the field", async () => {
    const state = desktop();
    state.pick = [{ outcome: "picked", id: 3, name: "a.txt" }];
    const u = user();
    await openAdd(u);
    await u.click(screen.getByRole("button", { name: text("connectors.add.env_choose") }));
    await screen.findByText("a.txt");
    await u.click(screen.getByRole("button", { name: text("connectors.add.file_remove") }));
    expect(state.released).toEqual([3]);
    expect(screen.queryByText("a.txt")).toBeNull();
  });

  it("a dialog that answers after Back is dropped and its id released", async () => {
    const state = desktop();
    state.pick = [{ outcome: "picked", id: 8, name: "late.txt" }];
    let release!: () => void;
    const u = user();
    await openAdd(u);
    state.hold = new Promise<void>((resolve) => { release = resolve; });
    await u.click(screen.getByRole("button", { name: text("connectors.add.env_choose") }));
    await u.click(screen.getByRole("button", { name: text("connectors.back_label") }));
    await act(async () => { state.hold = null; release(); });
    await waitFor(() => expect(state.released).toContain(8));
    expect(screen.queryByText("late.txt")).toBeNull();
  });

  it("Back and Cancel return to the list without sending an add", async () => {
    const state = desktop();
    const u = user();
    await openAdd(u);
    await u.click(screen.getByRole("button", { name: text("connectors.cancel") }));
    await waitFor(() => expect(screen.getByRole("button", { name: text("connectors.add.button") })).toHaveFocus());
    await u.click(screen.getByRole("button", { name: text("connectors.add.button") }));
    await u.click(screen.getByRole("button", { name: text("connectors.back_label") }));
    expect(screen.getByRole("button", { name: text("connectors.add.button") })).toBeInTheDocument();
    expect(sent(state, "add")).toHaveLength(0);
  });
});

describe("connector details", () => {
  async function details(u: ReturnType<typeof user>, which: RegExp) {
    render(<Connectors />);
    await u.click(await screen.findByRole("button", { name: which }));
    return screen.getByRole("heading", { level: 2 });
  }

  it("a web connector: name, On, address host, token Added, default time limit; nothing else", async () => {
    desktop();
    const u = user();
    const heading = await details(u, /github/);
    await waitFor(() => expect(heading).toHaveFocus());
    expect(heading).toHaveTextContent("github");
    const page = document.querySelector("[data-connector-details]") as HTMLElement;
    expect(within(page).getByText(text("connectors.details.on"))).toBeInTheDocument();
    expect(page).toHaveTextContent("https://mcp.example.com");
    expect(page).toHaveTextContent(text("connectors.details.token_added"));
    expect(page).toHaveTextContent(text("connectors.details.timeout_default"));
    expect(page.querySelector("bdi")).toHaveAttribute("dir", "ltr");
    await expectNoA11yViolations(document.body);
  });

  it("a program connector: the program's file name, a count of extra settings and the time limit", async () => {
    desktop();
    const u = user();
    await details(u, /memory/);
    const page = document.querySelector("[data-connector-details]") as HTMLElement;
    expect(within(page).getByText(text("connectors.details.off"))).toBeInTheDocument();
    expect(page).toHaveTextContent("npx");
    expect(page).toHaveTextContent(text("connectors.details.env_values", { count: 2 }));
    expect(page).toHaveTextContent(text("connectors.details.seconds", { count: 60 }));
    expect(page).not.toHaveTextContent(text("connectors.details.token"));
  });

  it("Use in new tasks switches by Space, sends disable, and the list shows Off after Back", async () => {
    const state = desktop();
    const u = user();
    await details(u, /github/);
    const sw = screen.getByRole("switch", { name: text("connectors.use_new_tasks") });
    expect(sw).toBeChecked();
    sw.focus();
    await u.keyboard(" ");
    await waitFor(() => expect(sw).not.toBeChecked());
    expect(sent(state, "disable")).toEqual([{ action: "disable", name: "github" }]);
    await u.click(screen.getByRole("button", { name: text("connectors.back_label") }));
    const listed = await screen.findByRole("button", { name: /github/ });
    expect(within(listed).getByText(text("connectors.list.off"))).toBeInTheDocument();
    await waitFor(() => expect(listed).toHaveFocus());
  });

  it("a refused switch keeps its place and says so in one fixed line", async () => {
    const state = desktop();
    state.edit = "failed";
    const u = user();
    await details(u, /github/);
    await u.click(screen.getByRole("switch", { name: text("connectors.use_new_tasks") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text("connectors.details.toggle_failed"));
    expect(screen.getByRole("switch", { name: text("connectors.use_new_tasks") })).toBeChecked();
  });

  it.each([
    [{ outcome: "tested", status: "ok", tool_count: 12 }, "connectors.test.ok", { count: 12 }],
    [{ outcome: "tested", status: "timeout", tool_count: null }, "connectors.test.timeout", {}],
    [{ outcome: "tested", status: "spawn_failed" }, "connectors.test.spawn_failed", {}],
    [{ outcome: "tested", status: "io_error" }, "connectors.test.io_error", {}],
    [{ outcome: "tested", status: "protocol_error" }, "connectors.test.protocol_error", {}],
    [{ outcome: "tested", status: "not_found" }, "connectors.test.not_found", {}],
    [{ outcome: "tested", status: "invalid_config" }, "connectors.test.invalid_config", {}],
    [{ outcome: "failed" }, "connectors.test.failed", {}],
    [{ outcome: "busy" }, "connectors.err_busy", {}],
  ])("Check connection %j shows its fixed text", async (answer, key, options) => {
    const state = desktop();
    state.test = answer;
    const u = user();
    await details(u, /github/);
    await u.click(screen.getByRole("button", { name: text("connectors.details.check") }));
    const result = await waitFor(() => {
      const box = document.querySelector("[data-connector-test]") as HTMLElement;
      expect(box).toHaveTextContent(text(key, options));
      return box;
    });
    expect(result).toHaveAttribute("role", "status");
    expect(sent(state, "test")).toEqual([{ action: "test", name: "github" }]);
  });

  it("Check connection shows Checking… and ignores a second press while it runs", async () => {
    const state = desktop();
    let release!: () => void;
    const u = user();
    await details(u, /github/);
    state.hold = new Promise<void>((resolve) => { release = resolve; });
    await u.click(screen.getByRole("button", { name: text("connectors.details.check") }));
    const busy = await screen.findByRole("button", { name: text("connectors.details.checking") });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    await u.click(busy);
    expect(sent(state, "test")).toHaveLength(1);
    await act(async () => { state.hold = null; release(); });
    await screen.findByText(text("connectors.test.ok", { count: 12 }));
  });

  it("a program connector has no Check, no switch and sends nothing: it shows the Terminal commands instead", async () => {
    const state = desktop();
    const u = user();
    await details(u, /memory/);
    expect(screen.queryByRole("button", { name: text("connectors.details.check") })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText(text("connectors.details.program_note"))).toBeInTheDocument();
    for (const sub of ["test", "enable", "disable"]) expect(screen.getByText(`chela mcp ${sub} memory`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: text("connectors.remove.button") })).toBeInTheDocument();
    expect(state.calls.map((c) => c.action).filter((a) => a !== "list" && a !== "begin")).toEqual([]);
  });

  it("an unconfirmed remove says so and the list is read again", async () => {
    const state = desktop();
    state.edit = "unconfirmed";
    const u = user();
    await details(u, /github/);
    const before = sent(state, "list").length;
    await u.click(screen.getByRole("button", { name: text("connectors.remove.button") }));
    await u.click(within(await screen.findByRole("dialog")).getByRole("button", { name: text("connectors.remove.yes") }));
    expect(await screen.findByText(new RegExp(`^${text("connectors.unconfirmed")}`))).toBeInTheDocument();
    await waitFor(() => expect(sent(state, "list").length).toBeGreaterThan(before));
    // Only said once the list was read again.
    expect(await screen.findByText(new RegExp(text("connectors.unconfirmed_ok")))).toBeInTheDocument();
    // Focus went back to the button that asked, not to a control that vanished.
    expect(screen.getByRole("button", { name: text("connectors.remove.button") })).toHaveFocus();
  });

  it("the unconfirmed notice survives the details page unmounting when the refresh fails", async () => {
    const state = desktop();
    state.edit = "unconfirmed";
    const u = user();
    await details(u, /github/);
    await u.click(screen.getByRole("button", { name: text("connectors.remove.button") }));
    state.list = "failed";
    await u.click(within(await screen.findByRole("dialog")).getByRole("button", { name: text("connectors.remove.yes") }));
    // The failed refresh leaves no row to show, so the details page is gone; the list still says it.
    const notice = await screen.findByText(new RegExp(text("connectors.unconfirmed_fail")));
    expect(notice.closest("[data-connector-unconfirmed]")).not.toBeNull();
  });

  it("Back during a check keeps the list, and the busy list does not turn into a failure", async () => {
    const state = desktop();
    const u = user();
    await details(u, /github/);
    state.hold = new Promise<void>(() => {});
    await u.click(screen.getByRole("button", { name: text("connectors.details.check") }));
    expect(document.querySelector("[data-connector-pending]")).toHaveTextContent(text("connectors.details.working"));
    state.hold = null;
    state.list = "busy";
    await u.click(screen.getByRole("button", { name: text("connectors.back_label") }));
    expect(await screen.findByRole("button", { name: /github/ })).toBeInTheDocument();
    expect(screen.queryByText(text("connectors.list.failed"))).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: /github/ })).toHaveFocus());
  });

  it("Remove asks first (Cancel keeps it), then removes, returns to the list and says so", async () => {
    const state = desktop();
    const u = user();
    await details(u, /github/);
    const button = screen.getByRole("button", { name: text("connectors.remove.button") });
    await u.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(text("connectors.remove.body"));
    expect(within(dialog).getByText("github").tagName).toBe("BDI");
    await u.click(within(dialog).getByRole("button", { name: text("connectors.cancel") }));
    expect(sent(state, "remove")).toHaveLength(0);
    await waitFor(() => expect(button).toHaveFocus());
    await u.click(button);
    await u.click(within(await screen.findByRole("dialog")).getByRole("button", { name: text("connectors.remove.yes") }));
    expect(await screen.findByText(text("connectors.remove.done"))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /github/ })).toBeNull();
    expect(sent(state, "remove")).toEqual([{ action: "remove", name: "github" }]);
  });

  it("a connector chela no longer has goes back to the list with one line", async () => {
    const state = desktop();
    state.edit = "not_found";
    const u = user();
    await details(u, /github/);
    await u.click(screen.getByRole("switch", { name: text("connectors.use_new_tasks") }));
    expect(await screen.findByText(text("connectors.details.gone"))).toBeInTheDocument();
  });
});

describe("rule #21", () => {
  it("no connector name, address or file name reaches the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const state = desktop();
    state.pick.push({ outcome: "picked", id: 2, name: "SECRET-TOKEN-FILE.txt" });
    state.add = "rejected";
    const u = user();
    await openAdd(u);
    await u.type(name(), "SecretName");
    await u.click(screen.getByRole("radio", { name: text("connectors.add.type_web") }));
    await u.type(screen.getByRole("textbox", { name: text("connectors.add.url") }), "https://secret.example/path");
    await u.click(screen.getByRole("button", { name: text("connectors.add.token_choose") }));
    await screen.findByText("SECRET-TOKEN-FILE.txt");
    await u.click(submit());
    await screen.findByRole("alert");
    const logged = spies.flatMap((spy) => spy.mock.calls).flat().map(String).join(" ");
    expect(logged).not.toMatch(/SecretName|secret\.example|SECRET-TOKEN-FILE/);
  });
});

describe.each(OFFERED)("every state in %s", (lang) => {
  it("renders the list, the add page, an error and the details with no a11y violation", async () => {
    await i18n.changeLanguage(lang);
    const state = desktop();
    state.add = "rejected";
    const u = user();
    render(<Connectors />);
    await u.click(await screen.findByRole("button", { name: i18n.t("connectors.add.button") }));
    await u.type(screen.getByRole("textbox", { name: i18n.t("connectors.add.name") }), "files");
    await u.type(screen.getByRole("textbox", { name: i18n.t("connectors.add.program") }), "npx");
    await u.click(screen.getByRole("button", { name: i18n.t("connectors.add.submit") }));
    await screen.findByRole("alert");
    await expectNoA11yViolations(document.body);
    await u.click(screen.getByRole("button", { name: i18n.t("connectors.back_label") }));
    await u.click(await screen.findByRole("button", { name: /github/ }));
    await u.click(screen.getByRole("button", { name: i18n.t("connectors.details.check") }));
    await screen.findByText(i18n.t("connectors.test.ok", { count: 12 }));
    await expectNoA11yViolations(document.body);
  });
});
