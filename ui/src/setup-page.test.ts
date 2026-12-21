// The desktop setup window (desktop/setup, #227) is a plain bundled page, not part of this app.
// It is tested here because this is where the DOM test runner lives: the real HTML and script run
// in jsdom against a fake Tauri `invoke`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resources } from "./i18n";
import { LOGIN_COMMAND } from "./layout/login-command";

declare global {
  interface Window {
    chelaSetupRefresh?: (version?: number) => Promise<void>;
  }
}

const read = (path: string) => readFileSync(resolve(process.cwd(), "..", path), "utf8");
const html = read("desktop/setup/index.html");
const css = read("desktop/setup/setup.css");
const script = read("desktop/setup/setup.js");
// The page's text is a generated copy of the catalogues' `setup.*` keys (scripts/gen-setup-strings.mjs).
const SETUP = new Function(
  `${script.slice(script.indexOf("// BEGIN GENERATED"), script.indexOf("// END GENERATED"))}\nreturn { LANGS, T };`,
)() as { LANGS: string[]; T: Record<string, Record<string, string>> };

const MODELS = [
  "chatgpt-codex/gpt-6.2-sol",
  "chatgpt-codex/gpt-6.2",
  "agent/claude-sonnet-5",
  "grok-sub/grok-4.7",
];

type Status = {
  /** Filled by the fake backend when a test leaves them out (see `backend`). */
  version?: number;
  session?: number;
  code?: string | null;
  mode: "starting" | "setup" | "failed" | "saved";
  need: "missing" | "invalid" | null;
  failure: string | null;
  editable: boolean;
  language: "en" | "th" | "ja" | "zh-Hans" | null;
  /** The saved app Theme; absent or null = follow the OS (#387). */
  theme?: string | null;
  models: string[];
  model: string | null;
  working_directory: string | null;
  suggested_folder: string | null;
  suggested_folder_exists: boolean;
  folder_confined: boolean;
  /** A sign-in failure's options (setup_cmd `SignInHelp`). */
  sign_in?: unknown;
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
  suggested_folder: null,
  suggested_folder_exists: false,
  folder_confined: false,
  ...over,
});

type Handler = (args: Record<string, unknown>) => unknown;
let handlers: Record<string, Handler>;
let invoke: ReturnType<typeof vi.fn>;

/**
 * The fake backend's ordering (setup_cmd `State`): one version that goes up on every change, the
 * last delivered code, and the last status read. A handler's status without a version gets the
 * next one when it is read (and the current code); a handler's save reply given as a plain
 * string (`starting`, `reopen`, or a rejected error key) becomes the real reply shape with the
 * state it leaves. Tests that need exact versions pass full objects instead.
 */
const backend = { version: 0, code: null as string | null, status: null as Status | null };
const next = () => ++backend.version;
const stamp = (st: Status): Status => ({
  session: 1,
  ...st,
  code: st.code === undefined ? backend.code : st.code,
  version: st.version ?? next(),
});
const asSaveReply = (out: unknown) => {
  if (out === "starting") {
    backend.code = null;
    return { next: out, status: stamp({ ...(backend.status ?? setupStatus()), mode: "starting", need: null, version: undefined, code: null }) };
  }
  if (out === "reopen") {
    return { next: out, status: stamp({ ...(backend.status ?? setupStatus()), mode: "saved", version: undefined }) };
  }
  return out;
};
const asSaveError = (e: unknown) =>
  typeof e === "string" ? { error: e, status: stamp({ ...(backend.status ?? setupStatus()), version: undefined }) } : e;

function mount(status: Status, more: Record<string, Handler> = {}) {
  handlers = {
    setup_status: () => status,
    setup_find_chela: () => ({ path: "/home/u/.local/bin/chela", status: "ok" }),
    ...more,
  };
  backend.code = null;
  backend.status = null;
  invoke = vi.fn((cmd: string, args: Record<string, unknown>) => {
    const h = handlers[cmd];
    if (!h) return Promise.reject("not_allowed");
    let out: Promise<unknown>;
    try {
      const value = h(args);
      out = value instanceof Promise ? value : Promise.resolve(value);
    } catch (e) {
      out = Promise.reject(e);
    }
    if (cmd === "setup_status") {
      return out.then((st) => {
        const stamped = stamp(st as Status);
        backend.status = stamped;
        return stamped;
      });
    }
    if (cmd === "setup_save") return out.then(asSaveReply, (e) => Promise.reject(asSaveError(e)));
    return out;
  });
  const doc = new DOMParser().parseFromString(html, "text/html");
  document.documentElement.lang = "en";
  document.body.replaceChildren(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke };
  // The page's own timers (a picker's cooldown re-render) belong to this mount only: a page
  // from an earlier mount must not re-render into this one's DOM.
  for (const timer of pageTimers.splice(0)) clearTimeout(timer);
  const pageSetTimeout = (fn: () => void, ms?: number) => {
    const timer = setTimeout(fn, ms);
    pageTimers.push(timer);
    return timer;
  };
  new Function("setTimeout", script)(pageSetTimeout);
}
const pageTimers: Array<ReturnType<typeof setTimeout>> = [];

const flush = async () => {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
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
/** Opens the language menu and picks one language, the way a person does. */
const chooseLang = async (code: string) => {
  await click("lang");
  byId("lang-menu").querySelector<HTMLElement>(`[data-lang="${code}"]`)!.click();
  await flush();
};
const press = async (key: string) => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await flush();
};
const items = () => Array.from(byId("lang-menu").querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
const catalogueText = (code: "en" | "th" | "ja" | "zh-Hans", key: string) => (resources[code].translation as Record<string, string>)[key];
const submit = async () => {
  byId("view-setup").dispatchEvent(new Event("submit", { cancelable: true }));
  await flush();
};
/** What run.rs `render_script` does: the code's version, then the fixed code, the text cleared. */
const deliver = (code: string, version = next()) => {
  backend.code = code;
  const s = byId("status");
  s.textContent = "";
  s.setAttribute("data-version", String(version));
  s.setAttribute("data-status", code);
};
/** Text a launch error could carry (chela cause codes, paths, OS messages): never on the page. */
const RAW = ["no cause reported", "readiness timed out", "config.json", "/home/u/secret", "CHELA_APP_"];
const expectNoRaw = () => {
  for (const raw of RAW) expect(document.documentElement.outerHTML).not.toContain(raw);
};
const saveCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === "setup_save");
/** The page's mirror of `picker::COOLDOWN`. */
const PICKER_COOLDOWN_MS = Number(/var PICKER_COOLDOWN_MS = (\d+);/.exec(script)?.[1]);
const waitCooldown = async () => {
  await vi.advanceTimersByTimeAsync(PICKER_COOLDOWN_MS + 50);
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Object.defineProperty(navigator, "language", { value: "en-US", configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
  delete (navigator as unknown as { platform?: string }).platform;
  delete (window as unknown as { chelaSetupRefresh?: unknown }).chelaSetupRefresh;
});

describe("setup page: missing settings", () => {
  it("shows the form with the found chela, no folder yet and the fixed models", async () => {
    mount(setupStatus());
    await flush();
    expect(visible("view-setup")).toBe(true);
    for (const v of ["view-starting", "view-error", "view-failed", "view-saved"]) expect(visible(v)).toBe(false);
    expect(text("title")).toBe("Set up chela app");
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
    deliver("failed:settings_missing");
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
    // The old launch error no longer applies (the saved start dropped it).
    expect(visible("view-error")).toBe(false);
    expect(visible("stop-note")).toBe(false);
    expect(document.activeElement).toBe(byId("title"));
  });

  it("the language picked here goes with the save (this session only)", async () => {
    mount(setupStatus(), { setup_pick_folder: () => "/home/u/chela work", setup_save: () => "starting" });
    deliver("failed:settings_missing");
    await flush();
    await chooseLang("ja");
    await click("folder-pick");
    await submit();
    expect(saveCalls()).toEqual([
      [
        "setup_save",
        { request: { executable: "/home/u/.local/bin/chela", working_directory: "/home/u/chela work", model: MODELS[0], language: "ja" } },
      ],
    ]);
  });

  // "No pick, no language": the exact toEqual in the test above this one (no language key) is the proof.

  it("a saved language from the status is not sent", async () => {
    mount(setupStatus({ language: "th" }), { setup_pick_folder: () => "/home/u/chela work", setup_save: () => "starting" });
    deliver("failed:settings_missing");
    await flush();
    await click("folder-pick");
    await submit();
    expect(saveCalls()).toHaveLength(1);
    expect(Object.keys((saveCalls()[0]![1] as { request: object }).request)).not.toContain("language");
  });

  it("does not save with a chela that failed its check", async () => {
    mount(setupStatus(), {
      setup_find_chela: () => ({ path: "/usr/local/bin/chela", status: "unsupported" }),
      setup_pick_folder: () => "/home/u/w",
    });
    await flush();
    expect(text("chela-msg")).toMatch(/doesn’t work with chela app/);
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
    reply = "folder_root";
    await submit();
    expect(text("folder-msg")).toBe("That is the top folder of the whole computer. Please choose a project folder.");
    expect(text("folder-msg")).not.toMatch(/home folder/);
    reply = "folder_not_project";
    await submit();
    expect(text("folder-msg")).toBe(
      "This folder holds your home folder or system files. Please choose a project folder, or make one inside your home folder.",
    );
    await chooseLang("th");
    expect(text("folder-msg")).toMatch(/^โฟลเดอร์นี้มีโฟลเดอร์บ้านหรือไฟล์ระบบอยู่/);
    await chooseLang("en");
    reply = "folder_shared";
    await submit();
    expect(text("folder-msg")).toMatch(/^Other people who use this computer could change this folder/);
    await chooseLang("th");
    expect(text("folder-msg")).toMatch(/^ผู้ใช้คนอื่นในเครื่องนี้แก้ไขโฟลเดอร์นี้/);
    await chooseLang("en");
    reply = "chela_not_chela";
    await submit();
    expect(text("chela-msg")).toBe("This file isn’t the chela program. Please choose another file.");
    reply = "save_failed";
    mount(setupStatus({ working_directory: "/home/u/w" }), { setup_save: () => Promise.reject(reply) });
    await flush();
    await submit();
    expect(text("save-msg")).toBe("The settings couldn’t be saved. Please try again.");
    // A refusal the page does not know is never shown as is.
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

describe("setup page: choices", () => {
  /**
   * Deferred IPC: every request except `setup_status` waits until the test releases it. Tracks
   * how many are in flight at once (the page has one request slot).
   */
  function deferredIpc(replies: Record<string, unknown>) {
    const queue: Array<{ cmd: string; release: () => void }> = [];
    let inFlight = 0;
    let most = 0;
    const handlers: Record<string, Handler> = {};
    for (const [cmd, value] of Object.entries(replies)) {
      handlers[cmd] = () =>
        new Promise((resolve) => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          queue.push({
            cmd,
            release: () => {
              inFlight -= 1;
              resolve(value);
            },
          });
        });
    }
    const release = async (cmd: string) => {
      const i = queue.findIndex((q) => q.cmd === cmd);
      expect(i, `${cmd} in flight`).toBeGreaterThanOrEqual(0);
      queue.splice(i, 1)[0]?.release();
      await flush();
    };
    const calls = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd).length;
    return { handlers, release, calls, most: () => most, pending: () => queue.map((q) => q.cmd) };
  }

  const PICKED = { path: "/opt/mine/chela", status: "ok" };
  const FOUND = { path: "/home/u/.local/bin/chela", status: "ok" };
  const blocked = (...ids: string[]) => {
    for (const id of ids) expect(byId(id).getAttribute("aria-disabled"), id).toBe("true");
  };

  it("discovery x picker and discovery x save: one request at a time, then the person's choice", async () => {
    const ipc = deferredIpc({ setup_find_chela: FOUND, setup_pick_chela: PICKED, setup_save: "starting" });
    mount(setupStatus({ working_directory: "/home/u/w" }), ipc.handlers);
    await flush();
    expect(ipc.pending()).toEqual(["setup_find_chela"]);
    blocked("chela-pick", "folder-pick", "save");
    await click("chela-pick");
    await click("folder-pick");
    await submit();
    expect(ipc.calls("setup_pick_chela") + ipc.calls("setup_pick_folder") + ipc.calls("setup_save")).toBe(0);
    await ipc.release("setup_find_chela");
    expect(text("chela-path")).toBe(FOUND.path);
    // The person then chooses another chela; Save waits for its check and sends it.
    await click("chela-pick");
    await submit();
    expect(ipc.calls("setup_save")).toBe(0);
    await ipc.release("setup_pick_chela");
    expect(text("chela-path")).toBe(PICKED.path);
    await submit();
    expect(ipc.pending()).toEqual(["setup_save"]);
    await ipc.release("setup_save");
    expect(visible("view-starting")).toBe(true);
    expect(saveCalls()[0]?.[1]).toMatchObject({ request: { executable: PICKED.path } });
    expect(ipc.most()).toBe(1);
  });

  it("picker x save and save x picker: neither starts while the other runs", async () => {
    const ipc = deferredIpc({ setup_find_chela: FOUND, setup_pick_chela: PICKED, setup_save: "starting" });
    mount(setupStatus({ working_directory: "/home/u/w" }), ipc.handlers);
    await flush();
    await ipc.release("setup_find_chela");
    await click("chela-pick");
    await submit();
    expect(ipc.pending()).toEqual(["setup_pick_chela"]);
    await ipc.release("setup_pick_chela");
    // Save in flight: no picker, no suggestion, no second save.
    await submit();
    expect(ipc.pending()).toEqual(["setup_save"]);
    blocked("chela-pick", "folder-pick", "save");
    await click("chela-pick");
    await click("folder-pick");
    await submit();
    expect(ipc.pending()).toEqual(["setup_save"]);
    await ipc.release("setup_save");
    expect(saveCalls()).toHaveLength(1);
    expect(saveCalls()[0]?.[1]).toMatchObject({ request: { executable: PICKED.path } });
    expect(ipc.most()).toBe(1);
  });

  it("picker x folder: a folder choice waits for the chela check, then both are saved", async () => {
    const ipc = deferredIpc({
      setup_find_chela: FOUND,
      setup_pick_chela: PICKED,
      setup_pick_folder: "/home/u/project",
      setup_save: "starting",
    });
    mount(setupStatus({ suggested_folder: "/home/u/chela" }), ipc.handlers);
    await flush();
    await ipc.release("setup_find_chela");
    await click("chela-pick");
    blocked("folder-pick", "folder-suggest");
    await click("folder-pick");
    await click("folder-suggest");
    expect(ipc.pending()).toEqual(["setup_pick_chela"]);
    expect(text("folder-path")).toBe("");
    await ipc.release("setup_pick_chela");
    await click("folder-pick");
    blocked("chela-pick", "save");
    await click("chela-pick");
    expect(ipc.pending()).toEqual(["setup_pick_folder"]);
    await ipc.release("setup_pick_folder");
    expect(text("folder-path")).toBe("/home/u/project");
    await submit();
    await ipc.release("setup_save");
    expect(saveCalls()[0]?.[1]).toMatchObject({
      request: { executable: PICKED.path, working_directory: "/home/u/project" },
    });
    expect(ipc.most()).toBe(1);
  });

  it("offers ~/chela, made only on save, and only when the person picks it", async () => {
    mount(setupStatus({ suggested_folder: "/home/u/chela", suggested_folder_exists: false }), {
      setup_save: () => "starting",
    });
    await flush();
    expect(text("folder-name")).toBe("No folder chosen yet");
    expect(visible("folder-suggest")).toBe(true);
    expect(text("folder-suggest")).toBe("Use a folder named “chela” in your home folder");
    expect(visible("folder-new")).toBe(false);
    await submit();
    expect(saveCalls()).toHaveLength(0);
    await click("folder-suggest");
    expect(text("folder-path")).toBe("/home/u/chela");
    expect(visible("folder-suggest")).toBe(false);
    expect(text("folder-new")).toBe("This folder doesn’t exist yet. It will be made when you save.");
    expect(visible("folder-new")).toBe(true);
    await submit();
    expect(saveCalls()[0]?.[1]).toMatchObject({ request: { working_directory: "/home/u/chela" } });
  });

  it("promises folder-only writes (1b wording) only where the app confines chela", async () => {
    mount(setupStatus({ language: "th", folder_confined: true }));
    await flush();
    expect(text("folder-help")).toMatch(/^chela สร้าง แก้ไข และย้ายไฟล์ได้เฉพาะในโฟลเดอร์นี้/);
    await chooseLang("en");
    expect(text("folder-help")).toMatch(/^chela can create, edit and move files only in this folder\./);
  });

  it("says something neutral where chela is not confined (Linux, Windows)", async () => {
    for (const confined of [false, undefined]) {
      mount(setupStatus({ folder_confined: confined as boolean }));
      await flush();
      expect(text("folder-help")).toMatch(/^chela starts its work in this folder\./);
      expect(text("folder-help")).not.toMatch(/only in this folder/);
      await chooseLang("th");
      expect(text("folder-help")).toMatch(/^chela เริ่มทำงานในโฟลเดอร์นี้/);
      expect(text("folder-help")).not.toMatch(/เฉพาะในโฟลเดอร์นี้/);
    }
  });

  it("re-renders an error already on screen when the language changes", async () => {
    mount(setupStatus({ working_directory: "/home/u/w" }), {
      setup_save: () => Promise.reject("not_offered"),
      setup_pick_folder: () => Promise.reject("picker_failed"),
    });
    await flush();
    await submit();
    expect(text("save-msg")).toBe("Please choose it again with the Choose… button.");
    await click("folder-pick");
    expect(text("folder-msg")).toBe("The window for choosing couldn’t open. Please try again.");
    await chooseLang("th");
    expect(text("save-msg")).toBe("กรุณาเลือกใหม่อีกครั้งด้วยปุ่ม “เลือก…”");
    expect(text("folder-msg")).toBe("เปิดหน้าต่างเลือกไม่ได้ กรุณาลองอีกครั้ง");
  });
});

describe("setup page: chela did not start", () => {
  it("explains a readiness timeout plainly and offers the settings", async () => {
    mount(setupStatus({ mode: "failed", need: null, failure: "not_ready", working_directory: "/home/u/w" }), {
      setup_save: () => "reopen",
    });
    deliver("failed:readiness_timeout");
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(visible("view-error")).toBe(false);
    expect(text("title")).toBe("chela didn’t start");
    expect(text("failed-text")).toMatch(/didn’t get ready in time/);
    // Rule #21: the chela-derived text is absent from the whole document, hidden parts included.
    expect(byId("status").textContent).toBe("");
    expectNoRaw();
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
    expect(text("save")).toBe("Save");
    await submit();
    expect(visible("view-saved")).toBe(true);
    expect(text("saved-text")).toMatch(/open chela app again/);
  });

  it("clears the failure's screen-reader text once Check settings → Save succeeds (#445)", async () => {
    mount(setupStatus({ mode: "failed", need: null, failure: "not_ready", working_directory: "/home/u/w" }), {
      setup_save: () => "reopen",
    });
    deliver("failed:readiness_timeout");
    await flush();
    expect(text("announce")).toMatch(/chela didn’t start: .*didn’t get ready in time/);
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
    await submit();
    expect(visible("view-saved")).toBe(true);
    // Only cleared: nothing new is written into the assertive region.
    expect(text("announce")).toBe("");
    expect(byId("announce").getAttribute("role")).toBe("alert");
  });

  const failedAt = (version: number, code: string | null = null) =>
    setupStatus({ mode: "failed", need: null, failure: "not_ready", working_directory: "/home/u/w", version, code });
  const held = <T,>() => {
    let release: (v: T) => void = () => {};
    const promise = new Promise<T>((r) => {
      release = r;
    });
    return { promise, release };
  };
  for (const order of ["reply first, then the status update", "status update first, then the reply"]) {
    it(`never leaves the failure's alert text in the Saved view, nor writes any (#445; ${order})`, async () => {
      mount(failedAt(40), {});
      await flush();
      expect(text("announce")).not.toBe("");
      await click("failed-change");
      const saving = held<unknown>();
      handlers.setup_save = () => saving.promise;
      handlers.setup_status = () => setupStatus({ ...failedAt(44, "failed:readiness_timeout+stop_unconfirmed"), mode: "saved" });
      // Any text written into the alert region from here on would be announced again.
      const written: string[] = [];
      const watch = new MutationObserver(() => {
        const now = byId("announce").textContent ?? "";
        if (now !== "") written.push(now);
      });
      watch.observe(byId("announce"), { childList: true, characterData: true, subtree: true });
      await submit();
      const reply = { next: "reopen", status: setupStatus({ ...failedAt(42), mode: "saved" }) };
      const update = async () => {
        deliver("failed:readiness_timeout+stop_unconfirmed", 43);
        await flush();
      };
      if (order.startsWith("reply")) {
        saving.release(reply);
        await flush();
        await update();
      } else {
        await update();
        saving.release(reply);
        await flush();
      }
      watch.takeRecords();
      watch.disconnect();
      expect(visible("view-saved")).toBe(true);
      expect(visible("stop-note")).toBe(true);
      expect(text("announce")).toBe("");
      expect(written).toEqual([]);
    });
  }

  it("says a too-old saved chela is too old and points to Check settings (#445)", async () => {
    for (const lang of ["en", "th", "ja", "zh-Hans"] as const) {
      mount(setupStatus({ mode: "failed", need: null, failure: "too_old", working_directory: "/home/u/w", language: lang }));
      await flush();
      expect(visible("view-failed")).toBe(true);
      expect(text("failed-text")).toBe(SETUP.T[lang]?.["failed.too_old"]);
      expect(text("failed-text")).not.toBe(SETUP.T[lang]?.["failed.other"]);
    }
    mount(setupStatus({ mode: "failed", need: null, failure: "too_old", working_directory: "/home/u/w" }));
    await flush();
    expect(text("failed-text")).toBe(
      "This chela is too old for chela app. Update it, or choose Check settings to pick a newer one.",
    );
    expect(text("announce")).toContain(text("failed-text"));
    expectNoRaw();
  });

  it("keeps the unconfirmed-stop warning in the failed, settings and saved views", async () => {
    mount(setupStatus({ mode: "failed", need: null, failure: "not_ready", working_directory: "/home/u/w" }), {
      setup_save: () => "reopen",
    });
    deliver("failed:readiness_timeout+stop_unconfirmed");
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(visible("stop-note")).toBe(true);
    expect(text("stop-note")).toBe("chela may still be running. If your computer seems slow, restart it.");
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
    expect(visible("stop-note")).toBe(true);
    await submit();
    expect(visible("view-saved")).toBe(true);
    expect(visible("stop-note")).toBe(true);
    await chooseLang("th");
    expect(text("stop-note")).toBe("chela อาจยังทำงานอยู่ ถ้าเครื่องช้าผิดปกติ ให้รีสตาร์ทเครื่อง");
    // Without the flag there is no warning.
    mount(setupStatus({ mode: "failed", need: null, failure: "not_ready" }));
    deliver("failed:readiness_timeout");
    await flush();
    expect(visible("stop-note")).toBe(false);
  });

  it("#196: sends a launch folder others could change back to the settings, with its own text", async () => {
    mount(setupStatus({ mode: "failed", need: null, failure: "folder_shared", working_directory: "/tmp/shared" }), {
      setup_save: () => "reopen",
    });
    deliver("failed:folder_shared");
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(text("failed-text")).toMatch(/other people who use this computer could change it/);
    expect(text("failed-text")).not.toMatch(/system folder/);
    expect(visible("failed-change")).toBe(true);
    await chooseLang("th");
    expect(text("failed-text")).toMatch(/ผู้ใช้คนอื่นในเครื่องนี้/);
    await chooseLang("en");
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
    await submit();
    expect(visible("view-saved")).toBe(true);
    expectNoRaw();
  });

  it("sends a launch-refused folder back to the settings, then asks to reopen", async () => {
    mount(setupStatus({ mode: "failed", need: null, failure: "folder", working_directory: "/Users" }), {
      setup_save: () => "reopen",
    });
    deliver("failed:folder_refused");
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(text("failed-text")).toMatch(/home folder, a folder that holds it, or a system folder/);
    expect(visible("failed-change")).toBe(true);
    expect(visible("stop-note")).toBe(false);
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
    await submit();
    expect(visible("view-saved")).toBe(true);
    expectNoRaw();
  });

  it("codex reproduction: two picker checks never overlap, and Save writes the latest pick", async () => {
    const resolvers: Array<(v: { path: string; status: string }) => void> = [];
    mount(setupStatus({ working_directory: "/home/u/w" }), {
      setup_pick_chela: () => new Promise((r) => resolvers.push(r)),
      setup_pick_folder: () => "/home/u/other",
      setup_save: () => "starting",
    });
    await flush();
    const picks = () => invoke.mock.calls.filter(([cmd]) => cmd === "setup_pick_chela").length;
    const folderPicks = () => invoke.mock.calls.filter(([cmd]) => cmd === "setup_pick_folder").length;
    // The first pick is still checking its file: the pickers and Save are disabled and inert.
    await click("chela-pick");
    expect(picks()).toBe(1);
    for (const id of ["chela-pick", "folder-pick", "save"]) {
      expect(byId(id).getAttribute("aria-disabled"), id).toBe("true");
    }
    await click("chela-pick");
    await click("folder-pick");
    await submit();
    expect(picks()).toBe(1);
    expect(folderPicks()).toBe(0);
    expect(saveCalls()).toHaveLength(0);
    // The older check finishes: its file is shown, and everything is enabled again (the chela
    // picker after its own cooldown, #242).
    resolvers[0]?.({ path: "/opt/old/chela", status: "ok" });
    await flush();
    expect(text("chela-path")).toBe("/opt/old/chela");
    for (const id of ["folder-pick", "save"]) {
      expect(byId(id).getAttribute("aria-disabled"), id).toBeNull();
    }
    await waitCooldown();
    expect(byId("chela-pick").getAttribute("aria-disabled")).toBeNull();
    // A second pick replaces it; Save sends exactly that one.
    await click("chela-pick");
    expect(picks()).toBe(2);
    resolvers[1]?.({ path: "/opt/new/chela", status: "ok" });
    await flush();
    expect(text("chela-path")).toBe("/opt/new/chela");
    await submit();
    expect(saveCalls()).toHaveLength(1);
    expect(saveCalls()[0]?.[1]).toMatchObject({ request: { executable: "/opt/new/chela" } });
  });

  it("explains the fixed sandbox and approval refusals, and offers settings only where they help", async () => {
    mount(setupStatus({ mode: "failed", need: null, failure: "sandbox", editable: true }));
    await flush();
    expect(text("failed-text")).toBe(
      "This chela is too old to keep its work inside your work folder, so chela app didn’t start it. Update chela, or check the settings to choose a newer one.",
    );
    expect(visible("failed-change")).toBe(true);
    await chooseLang("th");
    expect(text("failed-text")).toMatch(/^chela ตัวนี้เก่าเกินไป จำกัดงานให้อยู่ในโฟลเดอร์งานไม่ได้/);
    // The app sends approval as not editable: the settings cannot change the computer.
    mount(setupStatus({ mode: "failed", need: null, failure: "approval", editable: false }));
    await flush();
    expect(text("failed-text")).toMatch(/^chela can’t ask for your approval on this computer, so chela app didn’t start it\./);
    expect(text("failed-text")).not.toMatch(/check the settings|Check settings/i);
    expect(visible("failed-change")).toBe(false);
    await chooseLang("th");
    expect(text("failed-text")).toMatch(/^chela ขออนุญาตจากคุณในเครื่องนี้ไม่ได้/);
  });

  it("shows its own text for every failure the app can send (setup_cmd::Failure)", async () => {
    const rust = read("desktop/src-tauri/src/setup_cmd.rs");
    const block = /pub\(crate\) enum Failure \{([\s\S]*?)\n\}/.exec(rust)?.[1] ?? "";
    const keys = Array.from(block.matchAll(/^\s{4}([A-Z][A-Za-z]*),$/gm), (m) =>
      (m[1] ?? "").replace(/[A-Z]/g, (c, i: number) => (i ? "_" : "") + c.toLowerCase()),
    );
    expect(keys).toEqual(expect.arrayContaining(["not_ready", "sandbox", "approval", "folder", "other"]));
    const english = (key: string) => SETUP.T.en?.[`failed.${key}`] ?? `missing ${key}`;
    for (const key of keys) {
      for (const lang of SETUP.LANGS) expect(SETUP.T[lang], `${lang} ${key}`).toHaveProperty([`failed.${key}`]);
      mount(setupStatus({ mode: "failed", need: null, failure: key, editable: false }));
      await flush();
      expect(text("failed-text"), key).toBe(english(key));
      if (key !== "other") expect(text("failed-text"), key).not.toBe(english("other"));
    }
  });

  it("has a plain text for every failure key and hides the settings when they cannot help", async () => {
    for (const [failure, re] of [
      ["version", /version of chela/],
      ["cannot_start", /couldn’t run chela/],
      ["folder", /choose a project folder/],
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

describe("setup page: chela could not sign in", () => {
  const CHELA = "'/Users/u/.local/bin/chela'";
  const options = (over: Record<string, unknown> = {}) => ({
    codex_command: `${CHELA} login codex`,
    grok_command: `${CHELA} login grok`,
    grok_unconfirmed: false,
    ...over,
  });
  const signInFailure = (sign_in: unknown = options(), editable = true) => ({
    ...setupStatus({ mode: "failed", need: null, failure: "sign_in", editable }),
    sign_in,
  });
  const setClipboard = (writeText: (text: string) => Promise<void>) =>
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(writeText) }, configurable: true });
  afterEach(() => {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  });
  const steps = () => Array.from(byId("signin").querySelectorAll("ol.steps > li"));
  const shownOptions = () =>
    Array.from(byId("signin").querySelectorAll<HTMLElement>("ul.options > li")).filter((li) => !li.hidden).map((li) => li.id);
  /** Every service name the page shows must sit behind a fixed "If you use …" label. */
  const expectNoServiceClaimed = () => {
    for (const id of ["title", "failed-text", "signin-pick", "signin-device", "signin-reopen"]) {
      expect(text(id), id).not.toMatch(/ChatGPT|Grok|Claude|OpenAI|Anthropic/);
    }
  };

  it("one generic page: two numbered steps, an option per sign-in, the app's commands, Check settings", async () => {
    mount(signInFailure(), { setup_save: () => "reopen" });
    deliver("failed:sign_in_required");
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(text("title")).toBe("Sign in to your AI service");
    expect(text("failed-text")).toBe("chela couldn’t sign in to your AI service, so it didn’t start.");
    expect(byId("signin").querySelectorAll("ol.steps")).toHaveLength(1);
    expect(steps()).toHaveLength(2);
    expect(steps()[0]?.contains(byId("signin-opt-codex"))).toBe(true);
    expect(text("signin-pick")).toBe("Sign in again with the option for the AI service you use:");
    expect(text("signin-device")).toBe(
      "Run the command in Terminal. It shows a link and a code: open the link in your browser and enter the code.",
    );
    expect(shownOptions()).toEqual(["signin-opt-codex", "signin-opt-grok", "signin-opt-key"]);
    expect(text("signin-label-codex")).toBe("If you use ChatGPT:");
    expect(text("signin-cmd-codex")).toBe(`${CHELA} login codex`);
    expect(text("signin-label-grok")).toBe("If you use Grok:");
    expect(text("signin-cmd-grok")).toBe(`${CHELA} login grok`);
    expect(visible("signin-grok-unconfirmed")).toBe(false);
    expect(text("signin-label-key")).toBe("If you use an API key or another service:");
    expect(text("signin-key")).toBe("Check the key set up for chela, or check the settings to choose another model.");
    expect(text("signin-copy-codex")).toBe("Copy");
    expect(byId("signin-copy-codex").getAttribute("aria-describedby")).toBe("signin-label-codex signin-cmd-codex");
    expect(steps()[1]?.textContent?.trim()).toBe("When you’ve signed in, close this window and open chela app again.");
    expect(visible("failed-change")).toBe(true);
    expect(text("failed-change")).toBe("Check settings");
    expectNoServiceClaimed();
    // Rule #21: chela's cause codes never reach the page.
    expectNoRaw();
    for (const raw of ["provider_auth", "token_expired"]) expect(document.documentElement.outerHTML).not.toContain(raw);
    await chooseLang("th");
    expect(text("title")).toBe("เข้าสู่ระบบบริการ AI");
    expect(text("failed-text")).toBe("chela เข้าสู่ระบบบริการ AI ของคุณไม่ได้ จึงเริ่มทำงานไม่ได้");
    expect(text("signin-pick")).toBe("เข้าสู่ระบบอีกครั้งตามบริการ AI ที่คุณใช้:");
    expect(text("signin-device")).toBe("พิมพ์คำสั่งในแอป Terminal ระบบจะแสดงลิงก์และรหัส ให้เปิดลิงก์ในเบราว์เซอร์แล้วกรอกรหัส");
    expect(text("signin-label-codex")).toBe("ถ้าใช้ ChatGPT:");
    expect(text("signin-label-grok")).toBe("ถ้าใช้ Grok:");
    expect(text("signin-label-key")).toBe("ถ้าใช้คีย์ API หรือบริการอื่น:");
    expect(text("signin-key")).toBe("ตรวจคีย์ที่ตั้งไว้ให้ chela หรือตรวจการตั้งค่าเพื่อเลือกโมเดลอื่น");
    expect(text("signin-cmd-codex")).toBe(`${CHELA} login codex`);
    expect(text("signin-copy-grok")).toBe("คัดลอก");
    expect(text("signin-reopen")).toBe("เมื่อเข้าสู่ระบบเสร็จแล้ว ปิดหน้าต่างนี้แล้วเปิด chela app อีกครั้ง");
    expect(text("failed-change")).toBe("ตรวจการตั้งค่า");
    expectNoServiceClaimed();
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
  });

  it("Grok's command only when the app confirmed it; else the row says so, never that it can't", async () => {
    mount(signInFailure(options({ grok_command: null, grok_unconfirmed: true })));
    await flush();
    expect(visible("signin-opt-grok")).toBe(true);
    expect(visible("signin-card-grok")).toBe(false);
    expect(text("signin-cmd-grok")).toBe("");
    expect(text("signin-grok-unconfirmed")).toBe(
      "chela app couldn’t confirm that this version of chela supports signing in to Grok. Update chela, then sign in.",
    );
    expect(text("signin")).not.toMatch(/can’t sign in|cannot sign in/);
    expect(visible("signin-card-codex")).toBe(true);
    await chooseLang("th");
    expect(text("signin-grok-unconfirmed")).toBe(
      "chela app ยืนยันไม่ได้ว่า chela รุ่นนี้รองรับการเข้าสู่ระบบ Grok กรุณาอัปเดต chela แล้วเข้าสู่ระบบ",
    );
  });

  it("no command without an absolute chela path: the settings instead", async () => {
    for (const sign_in of [options({ codex_command: null, grok_command: null }), {}, null, "x", 7]) {
      mount(signInFailure(sign_in));
      await flush();
      const what = JSON.stringify(sign_in);
      expect(shownOptions(), what).toEqual(["signin-opt-nopath", "signin-opt-key"]);
      expect(visible("signin-device"), what).toBe(false);
      expect(text("signin-cmd-codex") + text("signin-cmd-grok"), what).toBe("");
      expect(document.body.textContent, what).not.toContain("login codex");
      expect(text("signin-label-nopath")).toBe("If you use ChatGPT or Grok:");
      expect(text("signin-nopath")).toBe(
        "chela app can show the sign-in command only when chela is set by its full path. Check the settings to choose chela, then sign in.",
      );
      expect(visible("failed-change"), what).toBe(true);
    }
    await chooseLang("th");
    expect(text("signin-nopath")).toMatch(/^chela app แสดงคำสั่งเข้าสู่ระบบได้เฉพาะเมื่อตั้ง chela ด้วยที่อยู่เต็ม/);
  });

  it("an odd command is not shown", async () => {
    for (const odd of ["", "x\nrm -rf /", "x".repeat(5000)]) {
      mount(signInFailure(options({ codex_command: odd })));
      await flush();
      expect(shownOptions(), JSON.stringify(odd)).toEqual(["signin-opt-nopath", "signin-opt-key"]);
    }
    mount(signInFailure(options({ grok_command: "y\u0007" })));
    await flush();
    expect(visible("signin-card-grok")).toBe(false);
    expect(visible("signin-card-codex")).toBe(true);
  });

  it("announces the sign-in failure with its own heading", async () => {
    mount(setupStatus({ mode: "starting", need: null }));
    await flush();
    handlers.setup_status = () => signInFailure();
    await window.chelaSetupRefresh?.();
    await flush();
    expect(text("announce")).toBe("Sign in to your AI service: chela couldn’t sign in to your AI service, so it didn’t start.");
    expect(document.activeElement?.id).toBe("title");
  });

  it("copies each command exactly as shown, and selects it when the clipboard refuses", async () => {
    setClipboard(() => Promise.resolve());
    mount(signInFailure());
    await flush();
    await click("signin-copy-grok");
    expect((navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls).toEqual([[`${CHELA} login grok`]]);
    expect(text("signin-copy-grok")).toBe("Copied");
    expect(text("signin-copy-codex")).toBe("Copy");
    expect(text("signin-copy-msg")).toBe("Copied");
    setClipboard(() => Promise.reject(new Error("denied")));
    await click("signin-copy-codex");
    expect(text("signin-copy-codex")).toBe("Copy");
    expect(text("signin-copy-msg")).toBe("Couldn’t copy. Select the command and copy it yourself.");
    expect(window.getSelection()?.toString()).toBe(`${CHELA} login codex`);
  });

  it("a code-only sign-in error has the same heading and one plain line", async () => {
    mount(setupStatus({ mode: "starting", need: null }));
    await flush();
    deliver("failed:sign_in_required+stop_unconfirmed");
    await flush();
    expect(visible("view-error")).toBe(true);
    expect(text("title")).toBe("Sign in to your AI service");
    expect(text("subtitle")).toBe("");
    expect(text("error-text")).toBe(
      "chela couldn’t sign in to your AI service, so it didn’t start. Sign in again or check its API key, then open chela app again.",
    );
    expect(visible("stop-note")).toBe(true);
    await chooseLang("th");
    expect(text("error-text")).toMatch(/^chela เข้าสู่ระบบบริการ AI ของคุณไม่ได้/);
  });

  it("other failures keep their page: no sign-in options", async () => {
    mount({ ...setupStatus({ mode: "failed", need: null, failure: "other", editable: true }), sign_in: options() });
    deliver("failed:chela_ended");
    await flush();
    expect(text("title")).toBe("chela didn’t start");
    expect(visible("signin")).toBe(false);
    expect(visible("failed-change")).toBe(true);
  });

  it("the app's command targets are the chat UI's (setup_cmd::sign_in_help vs LOGIN_COMMAND)", () => {
    const rust = read("desktop/src-tauri/src/setup_cmd.rs");
    expect(rust).toContain('login_command(chela, "codex")');
    expect(rust).toContain('login_command(chela, "grok")');
    expect(LOGIN_COMMAND).toEqual({ chatgpt: "chela login codex", grok: "chela login grok" });
  });

  it("the heading takes focus without a ring, the same in every view", () => {
    expect(css).toMatch(/#title:focus, #title:focus-visible \{ outline: none \}/);
  });
});

describe("setup page: starting and other errors", () => {
  for (const lang of ["en", "th"] as const) {
    it(`announces an async failure and moves focus to its heading (${lang})`, async () => {
      const th = lang === "th";
      mount(setupStatus({ mode: "starting", need: null, language: lang }));
      await flush();
      expect(text("announce")).toBe("");
      expect(byId("announce").getAttribute("role")).toBe("alert");
      // A code-only failure.
      deliver("failed:ui_missing");
      await flush();
      expect(text("announce")).toBe(
        th
          ? "เปิด chela app ไม่ได้: ส่วนหนึ่งของ chela app หายไป กรุณาติดตั้งแอปใหม่ แล้วเปิดอีกครั้ง"
          : "chela app can’t start: Part of chela app is missing. Please install the app again, then open it.",
      );
      expect(document.activeElement?.id).toBe("title");
      expect(byId("title").getAttribute("tabindex")).toBe("-1");
      // A readiness failure the app pushes: announced again with its own text.
      byId("lang").focus();
      handlers.setup_status = () =>
        setupStatus({ mode: "failed", need: null, failure: "not_ready", working_directory: "/home/u/w", language: lang });
      await window.chelaSetupRefresh?.();
      await flush();
      expect(text("announce")).toBe(
        th
          ? "chela เริ่มทำงานไม่ได้: chela ไม่พร้อมทำงานภายในเวลาที่กำหนด ปิดหน้าต่างนี้แล้วเปิด chela app อีกครั้ง ถ้ายังเป็นอยู่ ให้ตรวจการตั้งค่า"
          : "chela didn’t start: chela didn’t get ready in time. Close this window and open chela app again. If it happens again, check the settings.",
      );
      expect(document.activeElement?.id).toBe("title");
      // The same failure again (its code arriving) is not announced twice; nor is a language switch.
      byId("lang").focus();
      deliver("failed:readiness_timeout+stop_unconfirmed");
      await flush();
      expect(document.activeElement?.id).toBe("lang");
      // A language switch never re-announces: the region is only cleared.
      await chooseLang(th ? "en" : "th");
      expect(text("announce")).toBe("");
      expect(document.activeElement?.id).toBe("lang");
    });
  }

  it("does not announce the first form on load, but does when the app reopens it", async () => {
    mount(setupStatus({ working_directory: "/home/u/w" }), { setup_save: () => "starting" });
    await flush();
    expect(visible("view-setup")).toBe(true);
    expect(text("announce")).toBe("");
    await submit();
    expect(visible("view-starting")).toBe(true);
    expect(text("announce")).toBe("");
    byId("lang").focus();
    handlers.setup_status = () => setupStatus({ need: "invalid", working_directory: "/home/u/w" });
    await window.chelaSetupRefresh?.();
    await flush();
    expect(visible("view-setup")).toBe(true);
    expect(text("announce")).toBe("Set up chela app: Your saved settings don’t work any more. Please check them below.");
    expect(document.activeElement?.id).toBe("title");
  });

  it("shows Starting, then the app's fixed error text when one arrives", async () => {
    mount(setupStatus({ mode: "starting", need: null }));
    await flush();
    expect(visible("view-starting")).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("setup_find_chela", expect.anything());
    deliver("failed:ui_missing");
    await flush();
    expect(visible("view-error")).toBe(true);
    expect(text("title")).toBe("chela app can’t start");
    expect(text("error-text")).toBe("Part of chela app is missing. Please install the app again, then open it.");
    expectNoRaw();
  });

  it("shows fixed text for every code, adds the unconfirmed stop, and ignores anything else", async () => {
    mount(setupStatus({ mode: "starting", need: null }));
    await flush();
    deliver("failed:chat_failed+stop_unconfirmed");
    await flush();
    expect(text("error-text")).toBe("chela app couldn’t open its main window. Close this window and open it again.");
    expect(visible("stop-note")).toBe(true);
    expect(text("stop-note")).toBe("chela may still be running. If your computer seems slow, restart it.");
    deliver("failed:some_new_reason");
    await flush();
    expect(text("error-text")).toMatch(/^Something went wrong while starting\./);
    deliver("chela readiness timed out: no cause reported");
    await flush();
    expect(visible("view-starting")).toBe(true);
    expect(visible("view-error")).toBe(false);
    await chooseLang("th");
    deliver("failed:readiness_timeout");
    await flush();
    expect(text("error-text")).toMatch(/^chela ไม่พร้อมทำงาน/);
  });

  /** Every reason code `run::reason_code` can give (both fixed tables, plus the generic one). */
  const backendCodes = () => {
    const rust = read("desktop/src-tauri/src/run.rs");
    const codes = new Set<string>(["app_failed"]);
    for (const table of ["EXACT_REASONS", "PREFIX_REASONS"]) {
      const re = new RegExp(`const ${table}: \\[\\(&str, &str\\); \\d+\\] = \\[([\\s\\S]*?)\\n\\];`);
      const block = re.exec(rust)?.[1] ?? "";
      const found = Array.from(block.matchAll(/,\s*"([a-z_]+)"\s*,?\s*\)/g), (m) => m[1] ?? "");
      expect(found.length, table).toBeGreaterThan(5);
      for (const code of found) codes.add(code);
    }
    return codes;
  };

  it("knows every code the app can send (run::reason_code), in English and Thai", () => {
    const codes = backendCodes();
    expect(codes.has("folder_refused")).toBe(true);
    for (const code of codes) {
      for (const lang of SETUP.LANGS) expect(SETUP.T[lang], `${lang} ${code}`).toHaveProperty([`code.${code}`]);
    }
  });

  it("#242: a picker right after the other one runs; the same one waits, disabled with the fixed reason", async () => {
    mount(setupStatus(), {
      setup_pick_chela: () => ({ path: "/opt/tools/chela", status: "ok" }),
      setup_pick_folder: () => "/home/u/project",
    });
    await flush();
    const calls = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd).length;
    expect(visible("chela-wait")).toBe(false);
    await click("chela-pick");
    // The other picker is not held back by this one's cooldown.
    expect(byId("folder-pick").getAttribute("aria-disabled")).toBeNull();
    await click("folder-pick");
    expect(calls("setup_pick_chela")).toBe(1);
    expect(calls("setup_pick_folder")).toBe(1);
    expect(text("folder-path")).toBe("/home/u/project");
    // Each one now waits out its own cooldown: disabled, with the reason that describes it.
    for (const which of ["chela", "folder"]) {
      expect(byId(`${which}-pick`).getAttribute("aria-disabled"), which).toBe("true");
      expect(visible(`${which}-wait`), which).toBe(true);
      expect(text(`${which}-wait`), which).toBe("Please wait a moment, then choose again.");
      expect(byId(`${which}-pick`).getAttribute("aria-describedby"), which).toBe(which === "chela" ? "chela-wait chela-label chela-hidden-hint" : `${which}-wait ${which}-label`);
    }
    // A click while it waits is not sent.
    await click("chela-pick");
    expect(calls("setup_pick_chela")).toBe(1);
    // In Thai too.
    await chooseLang("th");
    expect(text("chela-wait")).toBe("กรุณารอสักครู่ แล้วเลือกอีกครั้ง");
    await waitCooldown();
    for (const which of ["chela", "folder"]) {
      expect(byId(`${which}-pick`).getAttribute("aria-disabled"), which).toBeNull();
      expect(visible(`${which}-wait`), which).toBe(false);
      // The chela button keeps the hidden-folder hint (#366); the folder button has nothing to describe.
      // The label stays as the description (and the chela button keeps the hint too); only the wait text goes.
      expect(byId(`${which}-pick`).getAttribute("aria-describedby"), which).toBe(which === "chela" ? "chela-label chela-hidden-hint" : `${which}-label`);
    }
    await click("chela-pick");
    expect(calls("setup_pick_chela")).toBe(2);
  });

  it("#242: the app's 'not now' refusals show the wait reason, not an error, never silently", async () => {
    for (const code of ["picker_cooling", "picker_busy"]) {
      mount(setupStatus(), { setup_pick_folder: () => Promise.reject(code) });
      await flush();
      await click("folder-pick");
      expect(text("folder-msg"), code).toBe("");
      expect(byId("folder-pick").getAttribute("aria-disabled"), code).toBe("true");
      expect(text("folder-wait"), code).toBe("Please wait a moment, then choose again.");
    }
  });

  it("mirrors the app's picker cooldown and refusal codes (picker.rs)", () => {
    const rust = read("desktop/src-tauri/src/picker.rs");
    expect(rust).toContain(`COOLDOWN: Duration = Duration::from_millis(${PICKER_COOLDOWN_MS});`);
    expect(script).toContain("var PICKER_WAIT = ['picker_cooling', 'picker_busy'];");
    expect(rust).toContain('pub const COOLING: &str = "picker_cooling";');
    expect(rust).toContain('pub const BUSY: &str = "picker_busy";');
  });

  it("shows its own text for every code the app can send (the runtime allowlist, not only i18n)", async () => {
    const english = (code: string) => SETUP.T.en?.[`code.${code}`] ?? `missing ${code}`;
    const generic = english("app_failed");
    for (const code of backendCodes()) {
      mount(setupStatus({ mode: "starting", need: null }));
      await flush();
      deliver(`failed:${code}`);
      await flush();
      expect(visible("view-error"), code).toBe(true);
      expect(text("error-text"), code).toBe(english(code));
      if (code !== "app_failed") expect(text("error-text"), code).not.toBe(generic);
    }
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
  it("names the app 'chela app' before any state arrives, and both pick buttons use the same word in each language", async () => {
    expect(html).toMatch(/<title>chela app<\/title>/);
    expect(html).toMatch(/id="title">chela app<\/h1>/);
    expect(html).not.toMatch(/chela-app/);
    for (const language of ["en", "th"] as const) {
      mount(setupStatus({ language }));
      await flush();
      expect(text("chela-pick"), language).toBe(text("folder-pick"));
      // The two buttons are told apart by the row each one belongs to.
      expect(byId("chela-pick").getAttribute("aria-label"), language).not.toBe(byId("folder-pick").getAttribute("aria-label"));
    }
  });

  it("Thai: the chela hint points at the button's own word", async () => {
    mount(setupStatus({ language: "th" }));
    await flush();
    expect(text("chela-pick")).toBe("เลือก…");
    expect(text("chela-msg")).toContain("กด “เลือก…”");
  });

  it("uses the saved language and switches live", async () => {
    mount(setupStatus({ language: "th" }));
    await flush();
    expect(document.documentElement.lang).toBe("th");
    expect(text("title")).toBe("ตั้งค่า chela app");
    expect(text("save")).toBe("บันทึกและเริ่มใช้งาน");
    expect((byId("model") as HTMLSelectElement).options[0]?.textContent).toBe("สมาชิก ChatGPT · chatgpt-codex/gpt-6.2-sol");
    await chooseLang("en");
    expect(document.documentElement.lang).toBe("en");
    expect(text("title")).toBe("Set up chela app");
    expect(text("lang-name")).toBe("English");
  });

  it("opens in English on a Thai system with nothing saved", async () => {
    Object.defineProperty(navigator, "language", { value: "th-TH", configurable: true });
    mount(setupStatus({ language: null }));
    await flush();
    expect(document.documentElement.lang).toBe("en");
    expect(text("title")).toBe("Set up chela app");
  });

  it.each(["ja", "zh-Hans"] as const)("uses a saved %s language", async (code) => {
    mount(setupStatus({ language: code }));
    await flush();
    expect(document.documentElement.lang).toBe(code);
    expect(text("title")).toBe(catalogueText(code, "setup.setup.title"));
  });

  it("shows the current language only, in the button and its name", async () => {
    mount(setupStatus());
    await flush();
    expect(text("lang-name")).toBe("English");
    expect(byId("lang").getAttribute("aria-label")).toBe("Language: English");
    expect(byId("lang").getAttribute("aria-label")).not.toMatch(/[\u0E00-\u0E7F]/);
    await chooseLang("th");
    expect(text("lang-name")).toBe("ภาษาไทย");
    expect(byId("lang").getAttribute("aria-label")).toBe("ภาษา: ภาษาไทย");
    expect(byId("lang").getAttribute("aria-label")).not.toMatch(/Language/);
    expect(document.activeElement?.id).toBe("lang");
  });

  it("lists every offered language in its own language, with the current one checked", async () => {
    mount(setupStatus({ language: "ja" }));
    await flush();
    expect(items().map((i) => i.getAttribute("lang"))).toEqual(["en", "th", "ja", "zh-Hans"]);
    expect(items().map((i) => i.textContent)).toEqual(["English", "ภาษาไทย", "✓日本語", "简体中文"]);
    expect(items().filter((i) => i.getAttribute("aria-checked") === "true").map((i) => i.dataset.lang)).toEqual(["ja"]);
    expect(byId("lang-menu").getAttribute("role")).toBe("menu");
    expect(byId("lang-menu").getAttribute("aria-label")).toBe(catalogueText("ja", "setup.lang.menu"));
  });

  describe("the language menu by keyboard", () => {
    beforeEach(async () => {
      mount(setupStatus());
      await flush();
      byId("lang").focus();
    });

    it("ArrowDown on the button opens the menu on the checked item", async () => {
      expect(byId("lang-menu").hidden).toBe(true);
      expect(byId("lang").getAttribute("aria-expanded")).toBe("false");
      await press("ArrowDown");
      expect(byId("lang-menu").hidden).toBe(false);
      expect(byId("lang").getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(items()[0]);
    });

    it("ArrowUp on the button opens the menu on the last item", async () => {
      await press("ArrowUp");
      expect(document.activeElement).toBe(items()[3]);
    });

    it("arrows wrap, Home and End jump", async () => {
      await press("ArrowDown");
      await press("ArrowUp");
      expect(document.activeElement).toBe(items()[3]);
      await press("ArrowDown");
      expect(document.activeElement).toBe(items()[0]);
      await press("End");
      expect(document.activeElement).toBe(items()[3]);
      await press("Home");
      expect(document.activeElement).toBe(items()[0]);
    });

    it("Enter chooses and returns focus to the button", async () => {
      await press("ArrowDown");
      await press("ArrowDown");
      await press("Enter");
      expect(document.documentElement.lang).toBe("th");
      expect(byId("lang-menu").hidden).toBe(true);
      expect(document.activeElement?.id).toBe("lang");
    });

    it("Space chooses", async () => {
      await press("ArrowUp");
      await press(" ");
      expect(document.documentElement.lang).toBe("zh-Hans");
      expect(document.activeElement?.id).toBe("lang");
    });

    it("Escape closes without changing the language and focuses the button", async () => {
      await press("Escape");
      expect(byId("lang-menu").hidden).toBe(true);
      await press("ArrowDown");
      await press("ArrowDown");
      await press("Escape");
      expect(byId("lang-menu").hidden).toBe(true);
      expect(document.documentElement.lang).toBe("en");
      expect(document.activeElement?.id).toBe("lang");
    });

    it("Tab closes the menu", async () => {
      await press("ArrowDown");
      await press("Tab");
      expect(byId("lang-menu").hidden).toBe(true);
      expect(byId("lang").getAttribute("aria-expanded")).toBe("false");
    });

    it("a click on the button toggles the menu once", async () => {
      await click("lang");
      expect(byId("lang-menu").hidden).toBe(false);
      await click("lang");
      expect(byId("lang-menu").hidden).toBe(true);
    });

    it("a press outside closes it", async () => {
      await click("lang");
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(byId("lang-menu").hidden).toBe(true);
    });
  });

  it("a failure arriving while the menu is open closes it and leaves focus on the failure heading", async () => {
    mount(setupStatus({ mode: "starting", need: null }));
    await flush();
    byId("lang").focus();
    await press("ArrowDown");
    expect(byId("lang-menu").hidden).toBe(false);
    expect(byId("lang").getAttribute("aria-expanded")).toBe("true");
    deliver("failed:ui_missing");
    await flush();
    expect(document.activeElement?.id).toBe("title");
    expect(byId("lang-menu").hidden).toBe(true);
    expect(byId("lang").getAttribute("aria-expanded")).toBe("false");
  });

  it("the language menu is locked while Save and start is pending and returns after a failed save", async () => {
    let fail: (e: string) => void = () => {};
    mount(setupStatus({ working_directory: "/home/u/w" }), {
      setup_save: () => new Promise<string>((_, rej) => (fail = rej)),
    });
    await flush();
    await chooseLang("ja");
    await click("lang");
    expect(byId("lang-menu").hidden).toBe(false);
    await submit();
    expect(byId("save").getAttribute("aria-disabled")).toBe("true");
    expect(byId("lang").getAttribute("aria-disabled")).toBe("true");
    expect(byId("lang-menu").hidden).toBe(true);
    await click("lang");
    expect(byId("lang-menu").hidden).toBe(true);
    byId("lang").focus();
    await press("ArrowDown");
    expect(byId("lang-menu").hidden).toBe(true);
    expect(byId("lang").getAttribute("aria-expanded")).toBe("false");
    fail("save_failed");
    await flush();
    expect(byId("lang").hasAttribute("aria-disabled")).toBe(false);
    expect(byId("lang-menu").hidden).toBe(true);
    await chooseLang("th");
    expect(byId("lang-name").textContent).toBe("ภาษาไทย");
  });

  it("a language switch only clears the alert region and never writes text into it", async () => {
    mount(setupStatus({ mode: "starting", need: null }));
    await flush();
    deliver("failed:readiness_timeout");
    await flush();
    expect(text("announce")).toMatch(/^chela app can’t start:/);
    const writes: string[] = [];
    const observer = new MutationObserver(() => writes.push(text("announce")));
    observer.observe(byId("announce"), { childList: true, characterData: true, subtree: true });
    await chooseLang("th");
    await chooseLang("en");
    observer.disconnect();
    expect(text("announce")).toBe("");
    expect(writes.every((w) => w === "")).toBe(true);
    expect(document.activeElement?.id).toBe("lang");
  });

  it("a saved language does not override a choice made in this session", async () => {
    mount(setupStatus({ language: "th" }));
    await flush();
    expect(document.documentElement.lang).toBe("th");
    await chooseLang("ja");
    handlers.setup_status = () => setupStatus({ language: "th" });
    await window.chelaSetupRefresh?.();
    await flush();
    deliver("failed:readiness_timeout");
    await flush();
    expect(document.documentElement.lang).toBe("ja");
    expect(text("lang-name")).toBe("日本語");
  });

  it("has the same keys in English and Thai, none empty", () => {
    const { LANGS, T: table } = SETUP;
    const en = Object.keys(table.en ?? {}).sort();
    expect(en.length).toBeGreaterThan(40);
    for (const lang of LANGS) {
      expect(Object.keys(table[lang] ?? {}).sort(), lang).toEqual(en);
      for (const k of en) expect(table[lang]?.[k], `${lang}.${k}`).not.toBe("");
    }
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

  it("takes every colour from the shared tokens: no hex or rgb literal in setup.css (G12), tokens.css linked first (#375)", () => {
    const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) ?? []).toEqual([]);
    expect(html.indexOf('href="tokens.css"')).toBeGreaterThan(-1);
    expect(html.indexOf('href="tokens.css"')).toBeLessThan(html.indexOf('href="setup.css"'));
    expect(html).not.toMatch(/class="tile"/);
  });

  it("draws notices as tint, tone border and normal text, and a 44px Save (#375)", () => {
    for (const tone of ["warn", "bad", "ok"]) {
      expect(css).toContain(`.note.${tone} { background: hsl(var(--${tone}) / var(--tint)); border: 1px solid hsl(var(--${tone}) / var(--signal-border-opacity)) }`);
    }
    expect(css).toMatch(/\.note\.warn, \.note\.bad, \.note\.ok \{ color: hsl\(var\(--fg\)\) \}/);
    expect(css).toMatch(/\.btnl \{ min-height: 44px;/);
  });

  it("keeps #status for the app's error delivery", () => {
    expect(html).toContain('id="status"');
  });
});

describe("setup page: one ordering, the backend version", () => {
  /** A held-back reply the test releases. */
  function held<T>() {
    let release: (v: T) => void = () => {};
    let fail: (e: unknown) => void = () => {};
    const promise = new Promise<T>((r, f) => {
      release = r;
      fail = f;
    });
    return { promise, release, fail };
  }
  const failedAt = (version: number, code: string | null = null) =>
    setupStatus({ mode: "failed", need: null, failure: "not_ready", working_directory: "/home/u/w", version, code });

  it("a stale status read after Save never brings the form back", async () => {
    mount(setupStatus({ working_directory: "/home/u/w", version: 10 }), {});
    await flush();
    const pull = held<Status>();
    const saving = held<unknown>();
    handlers.setup_status = () => pull.promise;
    handlers.setup_save = () => saving.promise;
    void window.chelaSetupRefresh?.(11);
    await submit();
    expect(text("save")).toBe("Saving…");
    saving.release({ next: "starting", status: setupStatus({ mode: "starting", need: null, version: 13, code: null }) });
    await flush();
    expect(visible("view-starting")).toBe(true);
    // The pull was read at version 11 (before the save was accepted): ignored.
    pull.release(setupStatus({ working_directory: "/home/u/w", version: 11 }));
    await flush();
    expect(visible("view-starting")).toBe(true);
    expect(visible("view-setup")).toBe(false);
  });

  it("a fresh launch failure wins over the save reply that started it, in either order", async () => {
    for (const order of ["failure first", "reply first"] as const) {
      mount(setupStatus({ working_directory: "/home/u/w", version: 20 }), {});
      await flush();
      const saving = held<unknown>();
      handlers.setup_save = () => saving.promise;
      await submit();
      // The backend: the save was accepted at 21 (the launch starts), the launch failed at 22,
      // its code was delivered at 23.
      const reply = { next: "starting", status: setupStatus({ mode: "starting", need: null, version: 21, code: null }) };
      const failure = failedAt(23, "failed:readiness_timeout+stop_unconfirmed");
      if (order === "reply first") {
        saving.release(reply);
        await flush();
        expect(visible("view-starting"), order).toBe(true);
      }
      handlers.setup_status = () => failure;
      await window.chelaSetupRefresh?.(22);
      deliver("failed:readiness_timeout+stop_unconfirmed", 23);
      await flush();
      if (order === "failure first") {
        saving.release(reply);
        await flush();
      }
      expect(visible("view-failed"), order).toBe(true);
      expect(visible("failed-change"), order).toBe(true);
      expect(byId("failed-change").getAttribute("aria-disabled"), order).toBeNull();
      expect(visible("stop-note"), order).toBe(true);
      expect(text("failed-text"), order).toMatch(/^chela didn’t get ready in time/);
      await click("failed-change");
      expect(visible("view-setup"), order).toBe(true);
    }
  });

  it("a late code: a newer one updates the view, an older one changes nothing", async () => {
    // A code-only launch error that arrives while Save is still waiting (its reply is older).
    mount(setupStatus({ working_directory: "/home/u/w", version: 30 }), {});
    await flush();
    const saving = held<unknown>();
    handlers.setup_save = () => saving.promise;
    handlers.setup_status = () => setupStatus({ mode: "starting", need: null, version: 33, code: "failed:ui_missing" });
    await submit();
    deliver("failed:ui_missing", 32);
    await flush();
    expect(visible("view-error")).toBe(true);
    expect(text("error-text")).toBe("Part of chela app is missing. Please install the app again, then open it.");
    saving.release({ next: "starting", status: setupStatus({ mode: "starting", need: null, version: 31, code: null }) });
    await flush();
    expect(visible("view-error")).toBe(true);
    expect(visible("view-setup")).toBe(false);

    // A recovery save, then the old launch's teardown code: the saved view stays, with the warning.
    mount(failedAt(40), {});
    await flush();
    await click("failed-change");
    handlers.setup_save = () => ({ next: "reopen", status: setupStatus({ ...failedAt(42), mode: "saved" }) });
    handlers.setup_status = () => setupStatus({ ...failedAt(44, "failed:readiness_timeout+stop_unconfirmed"), mode: "saved" });
    await submit();
    expect(visible("view-saved")).toBe(true);
    deliver("failed:readiness_timeout+stop_unconfirmed", 43);
    await flush();
    expect(visible("view-saved")).toBe(true);
    expect(visible("stop-note")).toBe(true);
    // A code older than what the page has is ignored.
    deliver("failed:chat_failed", 41);
    await flush();
    expect(visible("view-saved")).toBe(true);
    expect(visible("view-error")).toBe(false);
  });

  it("a status of the same version as one already applied is ignored", async () => {
    mount(failedAt(50), {});
    await flush();
    expect(visible("view-failed")).toBe(true);
    handlers.setup_status = () => setupStatus({ working_directory: "/home/u/w", version: 50 });
    await window.chelaSetupRefresh?.();
    expect(visible("view-failed")).toBe(true);
    // A push that says nothing newer does not even read.
    const reads = invoke.mock.calls.filter(([c]) => c === "setup_status").length;
    await window.chelaSetupRefresh?.(50);
    expect(invoke.mock.calls.filter(([c]) => c === "setup_status").length).toBe(reads);
  });

  it("while a save is in flight, Check settings waits for the slot (and the late reply is ignored)", async () => {
    mount(setupStatus({ working_directory: "/home/u/w", version: 60 }), {});
    await flush();
    const saving = held<unknown>();
    handlers.setup_save = () => saving.promise;
    await submit();
    handlers.setup_status = () => failedAt(62);
    await window.chelaSetupRefresh?.(62);
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(byId("failed-change").getAttribute("aria-disabled")).toBe("true");
    await click("failed-change");
    expect(visible("view-failed")).toBe(true);
    saving.release({ next: "starting", status: setupStatus({ mode: "starting", need: null, version: 61, code: null }) });
    await flush();
    expect(visible("view-failed")).toBe(true);
    expect(byId("failed-change").getAttribute("aria-disabled")).toBeNull();
    await click("failed-change");
    expect(visible("view-setup")).toBe(true);
  });
});


describe("setup page: hidden-folder hint for the chela picker (#366 item 13)", () => {
  const setPlatform = (value: string) => Object.defineProperty(navigator, "platform", { value, configurable: true });

  it("says how to show hidden folders, with the platform's shortcut, and describes the Choose button", async () => {
    setPlatform("MacIntel");
    mount(setupStatus());
    await flush();
    expect(text("chela-hidden-hint")).toMatch(/hidden folder/);
    expect(text("chela-hidden-hint")).toContain("⌘⇧.");
    expect(byId("chela-pick").getAttribute("aria-describedby")).toBe("chela-label chela-hidden-hint");
  });

  it("names Ctrl+H outside macOS and translates the hint to Thai", async () => {
    setPlatform("Linux x86_64");
    mount(setupStatus());
    await flush();
    expect(text("chela-hidden-hint")).toContain("Ctrl+H");
    expect(text("chela-hidden-hint")).not.toContain("⌘");
    await chooseLang("th");
    expect(text("chela-hidden-hint")).toMatch(/โฟลเดอร์ที่ซ่อน/);
    expect(text("chela-hidden-hint")).toContain("Ctrl+H");
  });

  it("keeps every language's table on the same keys", () => {
    const en = Object.keys(SETUP.T.en ?? {}).sort();
    expect(en.length).toBeGreaterThan(50);
    for (const lang of SETUP.LANGS) expect(Object.keys(SETUP.T[lang] ?? {}).sort(), lang).toEqual(en);
  });
});

describe("setup page: follows the app Theme (#387)", () => {
  const themeAttr = () => document.documentElement.dataset.theme;
  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-ready");
  });

  it("sets data-theme from the saved Theme, and follows the OS for nothing or an unknown value", async () => {
    for (const theme of ["light", "dark", "system"]) {
      mount(setupStatus({ theme }));
      await flush();
      expect(themeAttr(), theme).toBe(theme);
    }
    for (const theme of [null, undefined, "neon", ""] as Array<string | null | undefined>) {
      document.documentElement.dataset.theme = "dark";
      mount(setupStatus({ theme }));
      await flush();
      expect(themeAttr(), String(theme)).toBeUndefined();
    }
  });

  it("a later status with another Theme replaces it", async () => {
    let status = setupStatus({ mode: "starting", need: null, theme: "light" });
    mount(status, { setup_status: () => status });
    await flush();
    expect(themeAttr()).toBe("light");
    status = setupStatus({ theme: "dark" });
    await window.chelaSetupRefresh!();
    await flush();
    expect(themeAttr()).toBe("dark");
  });

  it("stays hidden until the first status answer (or its error), then shows", async () => {
    expect(css).toMatch(/html:not\(\[data-ready\]\)[^{]*\{[^}]*visibility: hidden/);
    document.documentElement.removeAttribute("data-ready");
    let answer: (v: Status) => void = () => undefined;
    mount(setupStatus(), { setup_status: () => new Promise<Status>((resolve) => (answer = resolve)) });
    await flush();
    expect(document.documentElement.hasAttribute("data-ready")).toBe(false);
    answer(setupStatus({ theme: "light" }));
    await flush();
    expect(document.documentElement.hasAttribute("data-ready")).toBe(true);
    expect(themeAttr()).toBe("light");
    document.documentElement.removeAttribute("data-ready");
    mount(setupStatus(), { setup_status: () => Promise.reject("failed") });
    await flush();
    expect(document.documentElement.hasAttribute("data-ready")).toBe(true);
  });

  it("with no status (the backend did not answer) there is no Theme: the OS decides", async () => {
    document.documentElement.removeAttribute("data-theme");
    mount(setupStatus(), { setup_status: () => Promise.reject("failed") });
    await flush();
    expect(themeAttr()).toBeUndefined();
  });
});

describe("setup page: chela too old or missing, and its version (#431)", () => {
  const RUST_URL = /INSTALL_GUIDE_URL: &str = "([^"]+)"/.exec(read("desktop/src-tauri/src/setup_cmd.rs"))?.[1];
  const JS_URL = /var INSTALL_URL = '([^']+)'/.exec(script)?.[1];
  const tooOld = (version: string | null = "1.40.2") => ({ path: "/home/u/.local/bin/chela", status: "too_old", version });

  it("shows the found version on the chela row, with no minimum anywhere", async () => {
    mount(setupStatus(), { setup_find_chela: () => ({ path: "/home/u/.local/bin/chela", status: "ok", version: "1.55.0" }) });
    await flush();
    expect(visible("chela-version")).toBe(true);
    expect(text("chela-version")).toBe("Version 1.55.0");
    expect(visible("chela-help")).toBe(false);
    mount(setupStatus(), { setup_find_chela: () => tooOld() });
    await flush();
    expect(text("chela-version")).toBe("Version 1.40.2");
    expect(text("chela-msg")).not.toMatch(/1\.50|\d\.\d/);
    await chooseLang("th");
    expect(text("chela-version")).toBe("เวอร์ชัน 1.40.2");
  });

  it("too old: a notice (not an error), the install steps, no 'choose it' link, and Save refuses", async () => {
    mount(setupStatus({ working_directory: "/home/u/w" }), { setup_find_chela: () => tooOld() });
    await flush();
    expect(text("chela-msg")).toBe(SETUP.T.en?.["chela.too_old"]);
    expect(byId("chela-msg").className).toBe("vmsg notice");
    expect(visible("chela-help")).toBe(true);
    expect(visible("help-choose")).toBe(false);
    expect(text("help-url")).toBe(JS_URL);
    await submit();
    // The footer says what to do about a too-old chela, not "choose another one".
    expect(text("save-msg")).toBe("This chela is too old. Update it, then choose Check again.");
    expect(saveCalls()).toHaveLength(0);
  });

  it("a successful Check again clears the footer's earlier refusal too", async () => {
    let answer: unknown = tooOld();
    mount(setupStatus({ working_directory: "/home/u/w" }), { setup_find_chela: () => answer });
    await flush();
    await submit();
    expect(text("save-msg")).toBe(SETUP.T.en?.["need.chela_too_old"]);
    answer = { path: "/home/u/.local/bin/chela", status: "ok", version: "1.55.0" };
    await click("help-check");
    expect(text("chela-msg")).toBe(SETUP.T.en?.["chela.ok"]);
    expect(text("save-msg")).toBe("");
  });

  it("a chela that is not too old but unusable keeps the general footer refusal", async () => {
    mount(setupStatus({ working_directory: "/home/u/w" }), {
      setup_find_chela: () => ({ path: "/home/u/.local/bin/chela", status: "not_chela" }),
    });
    await flush();
    await submit();
    expect(text("save-msg")).toBe(SETUP.T.en?.["need.chela_ok"]);
  });

  it("not found: the steps plus 'Already installed? Choose it…', which runs the picker", async () => {
    mount(setupStatus(), {
      setup_find_chela: () => ({ path: null, status: "not_found" }),
      setup_pick_chela: () => ({ path: "/opt/tools/chela", status: "ok", version: "1.51.0" }),
    });
    await flush();
    expect(byId("chela-msg").className).toBe("vmsg notice");
    expect(text("chela-msg")).toBe("We couldn’t find chela on this computer. Install it, or choose it if it’s already installed.");
    expect(visible("chela-help")).toBe(true);
    expect(visible("help-choose")).toBe(true);
    expect(visible("chela-version")).toBe(false);
    await click("help-choose");
    expect(invoke).toHaveBeenCalledWith("setup_pick_chela", {});
    expect(text("chela-path")).toBe("/opt/tools/chela");
    expect(visible("chela-help")).toBe(false);
    expect(text("chela-version")).toBe("Version 1.51.0");
  });

  it("Check again looks once more through the one request slot and clears the help when chela is fine", async () => {
    let answer: unknown = tooOld();
    let release: (v: unknown) => void = () => undefined;
    mount(setupStatus(), { setup_find_chela: () => answer });
    await flush();
    expect(visible("chela-help")).toBe(true);
    const finds = () => invoke.mock.calls.filter(([cmd]) => cmd === "setup_find_chela").length;
    expect(finds()).toBe(1);
    answer = new Promise((resolve) => (release = resolve));
    await click("help-check");
    expect(finds()).toBe(2);
    // While it looks: the line says so, the controls wait, and a second click does nothing.
    expect(text("chela-name")).toBe("Looking for chela…");
    expect(byId("chela-pick").getAttribute("aria-disabled")).toBe("true");
    byId("help-check").click();
    await flush();
    expect(finds()).toBe(2);
    release({ path: "/home/u/.local/bin/chela", status: "ok", version: "1.55.0" });
    await flush();
    expect(visible("chela-help")).toBe(false);
    expect(byId("chela-msg").className).toBe("vmsg ok");
    expect(text("chela-version")).toBe("Version 1.55.0");
    expect(document.activeElement).toBe(byId("chela-pick"));
  });

  it("Check again keeps focus on its button when chela is still too old", async () => {
    mount(setupStatus(), { setup_find_chela: () => tooOld() });
    await flush();
    byId("help-check").focus();
    await click("help-check");
    expect(visible("chela-help")).toBe(true);
    expect(document.activeElement).toBe(byId("help-check"));
  });

  it("Check again looks at the path shown first, so a chosen chela updated in place stays found", async () => {
    const finds = () => invoke.mock.calls.filter(([cmd]) => cmd === "setup_find_chela");
    let answer: unknown = tooOld();
    mount(setupStatus(), {
      setup_find_chela: () => answer,
      setup_pick_chela: () => ({ path: "/opt/tools/chela", status: "too_old", version: "1.40.2" }),
    });
    await flush();
    expect(finds()[0]).toEqual(["setup_find_chela", {}]);
    await click("chela-pick");
    expect(text("chela-path")).toBe("/opt/tools/chela");
    answer = { path: "/opt/tools/chela", status: "ok", version: "1.60.0" };
    await click("help-check");
    expect(finds()[1]).toEqual(["setup_find_chela", { current: "/opt/tools/chela" }]);
    expect(text("chela-path")).toBe("/opt/tools/chela");
    expect(text("chela-version")).toBe("Version 1.60.0");
  });

  it("a successful Check again clears an earlier picker error and shows the version", async () => {
    let answer: unknown = tooOld();
    mount(setupStatus(), { setup_find_chela: () => answer, setup_pick_chela: () => Promise.reject("picker_failed") });
    await flush();
    await click("chela-pick");
    expect(text("chela-msg")).toBe(SETUP.T.en?.["err.picker_failed"]);
    expect(visible("chela-version")).toBe(false);
    answer = { path: "/home/u/.local/bin/chela", status: "ok", version: "1.55.0" };
    await click("help-check");
    expect(text("chela-msg")).toBe(SETUP.T.en?.["chela.ok"]);
    expect(text("chela-version")).toBe("Version 1.55.0");
  });

  it("a refused save does not keep the old version next to the new state", async () => {
    mount(setupStatus({ working_directory: "/home/u/w" }), {
      setup_find_chela: () => ({ path: "/home/u/.local/bin/chela", status: "ok", version: "1.55.0" }),
      setup_save: () => Promise.reject("chela_too_old"),
    });
    await flush();
    expect(text("chela-version")).toBe("Version 1.55.0");
    await submit();
    expect(text("chela-msg")).toBe(SETUP.T.en?.["chela.too_old"]);
    expect(visible("chela-version")).toBe(false);
    expect(document.body.textContent).not.toContain("1.55.0");
  });

  it("Check again keeps its button on screen while it looks, and does not pull focus from where the person went", async () => {
    let answer: unknown = tooOld();
    let release: (v: unknown) => void = () => undefined;
    mount(setupStatus(), { setup_find_chela: () => answer });
    await flush();
    byId("help-check").focus();
    answer = new Promise((resolve) => (release = resolve));
    await click("help-check");
    expect(visible("chela-help")).toBe(true);
    expect(byId("help-check").getAttribute("aria-disabled")).toBe("true");
    byId("lang").focus();
    release(tooOld("1.41.0"));
    await flush();
    expect(text("chela-version")).toBe("Version 1.41.0");
    expect(document.activeElement).toBe(byId("lang"));
  });

  it("keeps the chela line mounted as a live status region, even when empty", async () => {
    mount(setupStatus());
    await flush();
    const line = byId("chela-msg");
    expect(line.getAttribute("role")).toBe("status");
    expect(line.getAttribute("aria-live")).toBe("polite");
    expect(line.hidden).toBe(false);
    expect(css).toMatch(/#chela-msg:empty \{[^}]*position: absolute/);
  });

  it("opens the install guide with no payload; one call at a time; a failure shows the address to go to", async () => {
    let fail = true;
    let release: (v?: unknown) => void = () => undefined;
    let pending: Promise<unknown> | null = null;
    mount(setupStatus(), {
      setup_find_chela: () => tooOld(),
      setup_open_install_guide: () => {
        if (pending) return pending;
        return fail ? Promise.reject("open_failed") : undefined;
      },
    });
    await flush();
    const opens = () => invoke.mock.calls.filter(([cmd]) => cmd === "setup_open_install_guide");
    await click("help-open");
    expect(opens()).toHaveLength(1);
    expect(opens()[0]).toEqual(["setup_open_install_guide", {}]);
    expect(text("help-open-msg")).toBe("Couldn’t open your browser. Go to the address above yourself.");
    expect(text("help-url")).toBe(JS_URL);
    // A later success clears it; a click while one is pending is one call.
    fail = false;
    pending = new Promise((resolve) => (release = resolve));
    await click("help-open");
    byId("help-open").click();
    await flush();
    expect(opens()).toHaveLength(2);
    expect(byId("help-open").getAttribute("aria-disabled")).toBe("true");
    release();
    await flush();
    expect(text("help-open-msg")).toBe("");
    expect(byId("help-open").hasAttribute("aria-disabled")).toBe(false);
  });

  it("mirrors the app's install address (setup_cmd.rs), and shows no other link", () => {
    expect(RUST_URL).toBeTruthy();
    expect(JS_URL).toBe(RUST_URL);
    expect(html).not.toMatch(/<a\s/i);
  });

  it("shows only a short semver as the version", async () => {
    for (const bad of ["<b>1</b>", `1.0.0+${"a".repeat(70)}`, "1 2", 7 as unknown as string]) {
      mount(setupStatus(), { setup_find_chela: () => tooOld(bad) });
      await flush();
      expect(visible("chela-version")).toBe(false);
      expect(document.documentElement.outerHTML).not.toContain("<b>1</b>");
    }
  });

  it("a refused save for a too-old chela lands on the chela field", async () => {
    mount(setupStatus({ working_directory: "/home/u/w" }), { setup_save: () => Promise.reject("chela_too_old") });
    await flush();
    await submit();
    expect(byId("chela-msg").className).toBe("vmsg notice");
    expect(text("chela-msg")).toBe(SETUP.T.en?.["chela.too_old"]);
    expect(visible("chela-help")).toBe(true);
  });

  it("a chela above the range (2.x) stays an error with no install steps", async () => {
    mount(setupStatus(), { setup_find_chela: () => ({ path: "/home/u/.local/bin/chela", status: "unsupported", version: "2.0.0" }) });
    await flush();
    expect(byId("chela-msg").className).toBe("vmsg bad");
    expect(text("chela-msg")).toBe(SETUP.T.en?.["chela.unsupported"]);
    expect(visible("chela-help")).toBe(false);
    expect(text("chela-version")).toBe("Version 2.0.0");
  });

  it("names the Check again button in the steps, in every language (WCAG 2.5.3)", () => {
    for (const lang of SETUP.LANGS) {
      const label = SETUP.T[lang]?.["help.check_again"] ?? "";
      expect(label, lang).not.toBe("");
      for (const key of ["help.step_check", "chela.too_old", "need.chela_too_old"]) expect(SETUP.T[lang]?.[key], `${lang} ${key}`).toContain(label);
    }
  });

  it("never names a minimum version or the install command", () => {
    for (const lang of SETUP.LANGS) {
      for (const [key, value] of Object.entries(SETUP.T[lang] ?? {})) {
        if (key === "chela.version" || !/^(chela\.(too_old|not_found)|help\.)/.test(key)) continue;
        expect(value, `${lang} ${key}`).not.toMatch(/\d|cargo/i);
      }
    }
  });
});
