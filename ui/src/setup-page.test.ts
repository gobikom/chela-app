// The desktop setup window (desktop/setup, #227) is a plain bundled page, not part of this app.
// It is tested here because this is where the DOM test runner lives: the real HTML and script run
// in jsdom against a fake Tauri `invoke`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

declare global {
  interface Window {
    chelaSetupRefresh?: () => Promise<void>;
  }
}

const read = (path: string) => readFileSync(resolve(process.cwd(), "..", path), "utf8");
const html = read("desktop/setup/index.html");
const css = read("desktop/setup/setup.css");
const script = read("desktop/setup/setup.js");

const MODELS = [
  "chatgpt-codex/gpt-6.2-sol",
  "chatgpt-codex/gpt-6.2",
  "agent/claude-sonnet-5",
  "grok-sub/grok-4.7",
];

type Status = {
  mode: "starting" | "setup" | "failed";
  need: "missing" | "invalid" | null;
  failure: string | null;
  editable: boolean;
  language: "en" | "th" | null;
  models: string[];
  model: string | null;
  working_directory: string | null;
};

const setupStatus = (over: Partial<Status> = {}): Status => ({
  mode: "setup",
  need: "missing",
  failure: null,
  editable: true,
  language: null,
  models: MODELS,
  model: null,
  working_directory: null,
  ...over,
});

type Handler = (args: Record<string, unknown>) => unknown;
let handlers: Record<string, Handler>;
let invoke: ReturnType<typeof vi.fn>;

function mount(status: Status, more: Record<string, Handler> = {}) {
  handlers = {
    setup_status: () => status,
    setup_find_chela: () => ({ path: "/home/u/.local/bin/chela", status: "ok" }),
    ...more,
  };
  invoke = vi.fn((cmd: string, args: Record<string, unknown>) => {
    const h = handlers[cmd];
    if (!h) return Promise.reject("not_allowed");
    try {
      const out = h(args);
      return out instanceof Promise ? out : Promise.resolve(out);
    } catch (e) {
      return Promise.reject(e);
    }
  });
  const doc = new DOMParser().parseFromString(html, "text/html");
  document.documentElement.lang = "en";
  document.body.replaceChildren(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke };
  new Function(script)();
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const byId = (id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el;
};
const visible = (id: string) => !byId(id).hidden;
const text = (id: string) => byId(id).textContent ?? "";
const click = async (id: string) => {
  byId(id).click();
  await flush();
};
const submit = async () => {
  byId("view-setup").dispatchEvent(new Event("submit", { cancelable: true }));
  await flush();
};
const saveCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === "setup_save");

beforeEach(() => {
  Object.defineProperty(navigator, "language", { value: "en-US", configurable: true });
});
afterEach(() => {
  delete (window as unknown as { chelaSetupRefresh?: unknown }).chelaSetupRefresh;
});

describe("setup page: missing settings", () => {
  it("shows the form with the found chela, no folder yet and the fixed models", async () => {
    mount(setupStatus());
    await flush();
    expect(visible("view-setup")).toBe(true);
    for (const v of ["view-starting", "view-error", "view-failed", "view-saved"]) expect(visible(v)).toBe(false);
    expect(text("title")).toBe("Set up chela-app");
    expect(text("chela-path")).toBe("/home/u/.local/bin/chela");
    expect(text("chela-msg")).toMatch(/Found it, and it works/);
    expect(text("folder-name")).toBe("No folder chosen yet");
    expect(visible("setup-invalid")).toBe(false);
    const options = Array.from((byId("model") as HTMLSelectElement).options);
    expect(options.map((o) => o.value)).toEqual(MODELS);
    expect(options[0]?.textContent).toBe("ChatGPT subscription · chatgpt-codex/gpt-6.2-sol");
    expect(options[2]?.textContent).toBe("Claude subscription (Claude Code) · agent/claude-sonnet-5");
    expect(text("model-honest")).toMatch(/can’t check sign-in yet/);
    expect(text("save")).toBe("Save and start");
    expect(byId("chela-pick").getAttribute("aria-label")).toBe("Choose… chela program");
    expect(byId("model").getAttribute("aria-describedby")).toBe("model-honest");
    expect(window.chelaSetupRefresh).toBeTypeOf("function");
  });

  it("asks for a folder before saving, then saves the three values and shows Starting", async () => {
    mount(setupStatus(), {
      setup_pick_folder: () => "/home/u/chela work",
      setup_save: () => "starting",
    });
    byId("status").textContent = "no settings: create config.json in the app config directory";
    await flush();
    expect(visible("view-error")).toBe(false);
    await submit();
    expect(text("save-msg")).toBe("Please choose a work folder first.");
    expect(saveCalls()).toHaveLength(0);
    expect(document.activeElement).toBe(byId("folder-pick"));

    await click("folder-pick");
    expect(text("folder-name")).toBe("chela work");
    expect(text("folder-path")).toBe("/home/u/chela work");
    const select = byId("model") as HTMLSelectElement;
    select.value = MODELS[2]!;
    select.dispatchEvent(new Event("change"));
    await submit();
    expect(saveCalls()).toEqual([
      [
        "setup_save",
        {
          request: {
            executable: "/home/u/.local/bin/chela",
            working_directory: "/home/u/chela work",
            model: MODELS[2],
          },
        },
      ],
    ]);
    expect(visible("view-starting")).toBe(true);
    expect(text("title")).toBe("Starting chela…");
    // The old launch error is cleared.
    expect(text("status")).toBe("");
    expect(document.activeElement).toBe(byId("title"));
  });

  it("does not save with a chela that failed its check", async () => {
    mount(setupStatus(), {
      setup_find_chela: () => ({ path: "/usr/local/bin/chela", status: "unsupported" }),
      setup_pick_folder: () => "/home/u/w",
    });
    await flush();
    expect(text("chela-msg")).toMatch(/doesn’t work with chela-app/);
    expect(byId("chela-msg").className).toContain("bad");
    await click("folder-pick");
    await submit();
    expect(text("save-msg")).toBe("This chela can’t be used. Please choose another one first.");
    expect(saveCalls()).toHaveLength(0);
  });

  it("lets the person choose chela when none was found", async () => {
    mount(setupStatus(), {
      setup_find_chela: () => ({ path: null, status: "not_found" }),
      setup_pick_chela: () => ({ path: "/opt/tools/chela", status: "ok" }),
    });
    await flush();
    expect(text("chela-name")).toBe("chela not chosen yet");
    expect(text("chela-msg")).toMatch(/couldn’t find chela/);
    await click("chela-pick");
    expect(text("chela-path")).toBe("/opt/tools/chela");
    expect(text("chela-msg")).toMatch(/Found it/);
  });

  it("a cancelled picker changes nothing; a failed one says so in plain words", async () => {
    mount(setupStatus(), {
      setup_pick_chela: () => null,
      setup_pick_folder: () => Promise.reject("picker_failed"),
    });
    await flush();
    await click("chela-pick");
    expect(text("chela-path")).toBe("/home/u/.local/bin/chela");
    await click("folder-pick");
    expect(text("folder-msg")).toBe("The window for choosing couldn’t open. Please try again.");
  });

  it("maps the app's refusal keys to the right field", async () => {
    let reply = "folder_home";
    mount(setupStatus({ working_directory: "/home/u" }), {
      setup_save: () => Promise.reject(reply),
    });
    await flush();
    await submit();
    expect(text("folder-msg")).toMatch(/whole home folder/);
    reply = "chela_not_chela";
    await submit();
    expect(text("chela-msg")).toBe("This file isn’t the chela program. Please choose another file.");
    reply = "save_failed";
    mount(setupStatus({ working_directory: "/home/u/w" }), { setup_save: () => Promise.reject(reply) });
    await flush();
    await submit();
    expect(text("save-msg")).toBe("The settings couldn’t be saved. Please try again.");
    // Anything that is not a short fixed key is never shown.
    reply = "Error: /secret/path denied";
    await submit();
    expect(text("save-msg")).toBe("Something went wrong. Please try again.");
  });

  it("marks a save in progress and ignores a second press", async () => {
    let finish: (v: string) => void = () => {};
    mount(setupStatus({ working_directory: "/home/u/w" }), {
      setup_save: () => new Promise<string>((r) => (finish = r)),
    });
    await flush();
    await submit();
    expect(text("save")).toBe("Saving…");
    expect(byId("save").getAttribute("aria-disabled")).toBe("true");
    await submit();
    expect(saveCalls()).toHaveLength(1);
    finish("starting");
    await flush();
    expect(visible("view-starting")).toBe(true);
  });

  it("says when saved settings stopped working and starts from them", async () => {
    mount(setupStatus({ need: "invalid", model: "glm-5.2", models: ["glm-5.2", ...MODELS], working_directory: "/home/u/w" }));
    await flush();
    expect(visible("setup-invalid")).toBe(true);
    const select = byId("model") as HTMLSelectElement;
    expect(select.value).toBe("glm-5.2");
    expect(select.options[0]?.textContent).toBe("Your saved model · glm-5.2 (saved)");
    expect(text("folder-path")).toBe("/home/u/w");
  });
});

describe("setup page: chela did not start", () => {
  it("explains a readiness timeout plainly and offers the settings", async () => {
    mount(setupStatus({ mode: "failed", need: null, failure: "not_ready", working_directory: "/home/u/w" }), {
      setup_save: () => "reopen",
    });
    byId("status").textContent = "chela readiness timed out: no cause reported";
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(visible("view-error")).toBe(false);
    expect(text("title")).toBe("chela didn’t start");
    expect(text("failed-text")).toMatch(/didn’t get ready in time/);
    // The raw text stays only in the hidden #status (smoke and log), not on screen.
    expect(byId("status").closest("[hidden]")).not.toBeNull();
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
    expect(text("save")).toBe("Save");
    await submit();
    expect(visible("view-saved")).toBe(true);
    expect(text("saved-text")).toMatch(/open chela-app again/);
  });

  it("has a plain text for every failure key and hides the settings when they cannot help", async () => {
    for (const [failure, re] of [
      ["version", /version of chela/],
      ["cannot_start", /couldn’t run chela/],
      ["other", /Something went wrong while starting chela/],
      ["unknown-key", /Something went wrong while starting chela/],
    ] as const) {
      mount(setupStatus({ mode: "failed", need: null, failure, editable: false }));
      await flush();
      expect(text("failed-text")).toMatch(re);
      expect(visible("failed-change")).toBe(false);
    }
  });
});

describe("setup page: starting and other errors", () => {
  it("shows Starting, then the app's fixed error text when one arrives", async () => {
    mount(setupStatus({ mode: "starting", need: null }));
    await flush();
    expect(visible("view-starting")).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("setup_find_chela", expect.anything());
    byId("status").textContent = "the desktop app needs the built UI: reinstall the app, then reopen it";
    await flush();
    expect(visible("view-error")).toBe(true);
    expect(text("title")).toBe("chela-app can’t start");
  });

  it("switches to the form when the app pushes a refresh", async () => {
    let status = setupStatus({ mode: "starting", need: null });
    mount(status);
    handlers.setup_status = () => status;
    await flush();
    status = setupStatus();
    await window.chelaSetupRefresh?.();
    await flush();
    expect(visible("view-setup")).toBe(true);
  });

  it("still renders when there is no IPC at all", async () => {
    mount(setupStatus());
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = undefined;
    await window.chelaSetupRefresh?.();
    expect(text("title")).not.toBe("");
  });
});

describe("setup page: language", () => {
  it("uses the saved language and switches live", async () => {
    mount(setupStatus({ language: "th" }));
    await flush();
    expect(document.documentElement.lang).toBe("th");
    expect(text("title")).toBe("ตั้งค่า chela-app");
    expect(text("save")).toBe("บันทึกและเริ่มใช้งาน");
    expect((byId("model") as HTMLSelectElement).options[0]?.textContent).toBe("สมาชิก ChatGPT · chatgpt-codex/gpt-6.2-sol");
    await click("lang");
    expect(document.documentElement.lang).toBe("en");
    expect(text("title")).toBe("Set up chela-app");
    expect(text("lang")).toBe("ไทย");
  });

  it("has the same keys in English and Thai, none empty", () => {
    const start = script.indexOf("var T = ");
    const end = script.indexOf("var CHELA_STATUS");
    const table = new Function(`return ${script.slice(start + 8, end).trim().replace(/;$/, "")}`)() as Record<
      string,
      Record<string, string>
    >;
    const en = Object.keys(table.en ?? {}).sort();
    const th = Object.keys(table.th ?? {}).sort();
    expect(en.length).toBeGreaterThan(40);
    expect(th).toEqual(en);
    for (const lang of ["en", "th"]) for (const k of en) expect(table[lang]?.[k], `${lang}.${k}`).not.toBe("");
  });
});

describe("setup page: CSP and markup rules", () => {
  it("offers the same fixed models as the app (setup_cmd::MODELS)", () => {
    const rust = read("desktop/src-tauri/src/setup_cmd.rs");
    const list = /pub\(crate\) const MODELS: \[&str; \d+\] = \[([^\]]*)\]/.exec(rust)?.[1] ?? "";
    expect(Array.from(list.matchAll(/"([^"]+)"/g), (m) => m[1])).toEqual(MODELS);
  });

  it("has no inline script or style and never writes HTML", () => {
    expect(html).not.toMatch(/<script>|<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<style|style=/);
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|setAttribute\(\s*['"]style/);
    expect(css).not.toMatch(/@import|url\(/);
  });

  it("keeps #status for the app's error delivery", () => {
    expect(html).toContain('id="status"');
  });
});
