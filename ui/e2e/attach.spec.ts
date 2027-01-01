import type { PromptFileFailure } from "../src/protocol";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";
import en from "../src/i18n/en.json" with { type: "json" };

// "Add files" against a stub desktop host: the button and chips on Home and in a task, drag and drop, the refusals, the
// ten-file limit, and what is actually sent. The host's checks are tested in desktop/src-tauri/src/attach.rs.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

type File = { name: string; nameOnly: boolean; id?: string; size?: number; width?: number; height?: number; preview?: boolean };
type Found = { files: File[]; pending: File[]; pictures: number; outside: number; unusable: number; over: number };
type AttachCall = { scope: string; request: { op: string; folder?: string; id?: string; bytes?: number[] } };
type HostWindow = typeof window & { __TAURI_INTERNALS__?: unknown; __asked: AttachCall[]; __found: unknown; __confirmed: unknown };
const found = (names: string[], more: Partial<Found> = {}): Found => ({ files: names.map((name) => ({ name, nameOnly: name.endsWith(".pdf"), size: 3000 })), pending: [], pictures: 0, outside: 0, unusable: 0, over: 0, ...more });
const answerWith = (page: Page, reply: Found) => page.evaluate((r) => { (window as unknown as HostWindow).__found = r; }, reply);
const asked = (page: Page) => page.evaluate(() => (window as unknown as HostWindow).__asked);
const drag = (page: Page, what: string) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("chela-files", { detail })), what);

async function start(page: Page, scheme: "light" | "dark", options?: Parameters<typeof installFakeBridge>[1]) {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const w = window as unknown as HostWindow;
    w.__asked = [];
    w.__found = null;
    w.__confirmed = null;
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: AttachCall | ArrayBuffer, options?: { headers?: Record<string, string> }) => {
        if (command !== "attach_files" || !args) throw "unavailable";
        if (args instanceof ArrayBuffer) {
          const scope = options?.headers?.["X-Chela-Attachment-Scope"];
          if (!scope) throw "unavailable";
          w.__asked.push({ scope, request: { op: "paste", bytes: Array.from(new Uint8Array(args)) } });
          return w.__found;
        }
        w.__asked.push(args);
        return args.request.op === "confirm" ? w.__confirmed : w.__found;
      },
    };
  });
  const bridge = await installFakeBridge(page, options);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  return bridge;
}

const axe = async (page: Page, step: string) => {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations.map((v) => `${step} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
};

const prompts = (sent: Record<string, unknown>[]) => sent.filter((frame) => frame.type === "managed_prompt");

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: add files on Home by keyboard, remove one, send their names`, async ({ page }) => {
    const bridge = await start(page, scheme);
    const home = page.locator("[data-home]");
    const add = home.getByRole("button", { name: "Add files" });
    await answerWith(page, found(["a.csv", "reports/invoice 0412.pdf", "notes.txt"], { pictures: 1, outside: 2 }));
    await add.focus();
    await page.keyboard.press("Enter");
    const chips = home.getByRole("list", { name: "Files to send" }).getByRole("listitem");
    await expect(chips).toHaveCount(3);
    await expect(chips.nth(0)).toContainText(/3\s*kB/i);
    await expect(chips.nth(1)).toContainText("Name only");
    await expect(home.getByText("3 files added")).toBeAttached();
    await expect(home.getByText("chela can't look at pictures yet")).toBeVisible();
    await expect(home.getByText("2 files were not added. Move them into")).toBeVisible();
    await axe(page, "chips and notices");
    expect((await asked(page))[0]).toMatchObject({ scope: /^draft:[a-f0-9]{32}$/, request: { op: "dialog", folder: expect.any(String) } });

    // Removing by keyboard keeps focus on the next chip's remove button, then on "Add files".
    await home.getByRole("button", { name: "Remove a.csv" }).focus();
    await page.keyboard.press("Enter");
    await expect(home.getByRole("button", { name: "Remove reports/invoice 0412.pdf" })).toBeFocused();
    await home.getByRole("button", { name: "Remove notes.txt" }).press("Enter");
    await expect(home.getByRole("button", { name: "Remove reports/invoice 0412.pdf" })).toBeFocused();
    await expect(chips).toHaveCount(1);
    // With the last chip gone, focus is back on "Add files", which adds them again for the send.
    await home.getByRole("button", { name: "Remove reports/invoice 0412.pdf" }).press("Enter");
    await expect(chips).toHaveCount(0);
    await expect(add).toBeFocused();
    await answerWith(page, found(["reports/invoice 0412.pdf"]));
    await page.keyboard.press("Enter");
    await expect(chips).toHaveCount(1);

    await page.locator("#home-input").fill("Sum these");
    await page.locator("#home-input").press("Enter");
    await expect.poll(() => prompts(bridge.sent).length).toBe(1);
    const sent = prompts(bridge.sent)[0]!;
    expect(sent.text).toMatch(/^Sum these\n\nAdded files, by path inside the task folder\..*\n- "reports\/invoice 0412\.pdf"$/);
    // What is kept is what was sent: no second "shown" copy.
    expect(sent).not.toHaveProperty("shown");
    // The bubble draws the typed words and a chip, not the list's text.
    const bubble = page.getByRole("log").locator("[data-sent-files]");
    await expect(bubble.getByRole("listitem")).toHaveCount(1);
    await expect(page.getByRole("log")).toContainText("Sum these");
    await expect(page.getByRole("log")).not.toContainText("Added files, by path");
    await axe(page, "sent");
  });

  test(`${scheme}: files held for another folder are named on Home, and can be removed`, async ({ page }) => {
    await start(page, scheme);
    const home = page.locator("[data-home]");
    await answerWith(page, found(["a.csv", "notes.txt"]));
    await home.getByRole("button", { name: "Add files" }).click();
    await expect(home.locator("[data-file]")).toHaveCount(2);
    await page.locator('[data-chips="home"] [data-chip="folder"]').click();
    await page.getByText("~/Documents/shop").last().click();
    await page.keyboard.press("Escape");
    await expect(home.locator("[data-held-elsewhere]")).toContainText("2 files from Downloads are not in this message.");
    await axe(page, "held line");
    await home.getByRole("button", { name: "Remove", exact: true }).press("Enter");
    await expect(home.locator("[data-held-elsewhere]")).toHaveCount(0);
    await expect(home.getByRole("button", { name: "Add files" })).toBeFocused();
  });

  test(`${scheme}: in a task, drop files, stop at ten, send`, async ({ page }) => {
    const bridge = await start(page, scheme);
    await page.locator("#home-input").fill("Plan my folder");
    await page.locator("#home-input").press("Enter");
    await expect.poll(() => prompts(bridge.sent).length).toBe(1);
    const composer = page.locator("[data-composer]:visible");
    await expect(composer.getByRole("button", { name: "Add files" })).toBeEnabled();

    await answerWith(page, found(Array.from({ length: 12 }, (_, i) => `file-${i}.txt`)));
    await drag(page, "enter");
    await expect(page.locator("[data-drop]")).toContainText("Drop files to add them");
    await axe(page, "drop overlay");
    await drag(page, "leave");
    await expect(page.locator("[data-drop]")).toHaveCount(0);
    await drag(page, "enter");
    await drag(page, "drop");
    await expect(page.locator("[data-drop]")).toHaveCount(0);
    await expect(composer.locator("[data-file]")).toHaveCount(10);
    await expect(page.getByText("2 files were not added. Remove some")).toBeVisible();
    expect(await asked(page)).toEqual([{ scope: expect.stringMatching(/^task:[a-f0-9]{16}$/), request: { op: "drop" } }]);
    await axe(page, "ten files");

    await page.getByRole("button", { name: "Close this message" }).click();
    await expect(page.getByText("2 files were not added. Remove some")).toHaveCount(0);
    await page.locator("textarea:visible").fill("Read them");
    await page.locator("textarea:visible").press("Enter");
    await expect.poll(() => prompts(bridge.sent).length).toBe(2);
    const text = String(prompts(bridge.sent)[1]!.text);
    expect(text.split("\n").filter((line) => line.startsWith('- "'))).toHaveLength(10);
    expect(prompts(bridge.sent)[1]).not.toHaveProperty("shown");
    await expect(composer.locator("[data-file]")).toHaveCount(0);
  });
}

test("Home stages an outside text file only after consent; a refused picture returns to the task composer", async ({ page }) => {
  const bridge = await start(page, "light");
  const home = page.locator("[data-home]");
  const addFiles = home.getByRole("button", { name: "Add files" });
  const input = page.locator("#home-input");
  const id = "a".repeat(32);
  const textId = "d".repeat(32);
  const pendingId = "pending-0000000000000001";
  const picture = { name: "receipt.png", nameOnly: false, id, size: 100, width: 12, height: 10, preview: false };
  const outside = { name: "memo.txt", nameOnly: false, id: pendingId, size: 64, preview: false };
  await answerWith(page, found(["notes.txt"], { pending: [outside] }));
  await page.evaluate((r) => { (window as unknown as HostWindow).__confirmed = r; }, found([], { files: [{ ...outside, id: textId }] }));

  await addFiles.click();
  const questionName = en["attach.outside_confirm_title_single"].replace("{{name}}", "memo.txt");
  const question = home.getByRole("region", { name: questionName, exact: true });
  await expect(question.getByRole("heading")).toHaveText(questionName);
  await expect(question).toHaveAccessibleDescription("If you add this file, chela will read it for this message and send its text to the AI service.");
  const cancel = question.getByRole("button", { name: en["attach.outside_confirm_cancel"], exact: true });
  await expect(addFiles).toBeFocused();
  await expect(cancel).toBeVisible();
  await expect(home.getByRole("button", { name: "Remove memo.txt" })).toHaveCount(0);
  await input.fill("Check this receipt");
  await input.press("Enter");
  expect(bridge.managed.filter((frame) => frame.type === "create")).toHaveLength(0);
  await expect(question).toBeVisible();
  const pendingSend = home.getByRole("button", { name: "Send", exact: true });
  await expect(pendingSend).toHaveAttribute("aria-disabled", "true");
  await expect(pendingSend).toHaveAccessibleDescription(en["attach.outside_answer_first"]);
  await axe(page, "outside attachment question");
  await cancel.click();
  await expect(input).toBeFocused();
  await expect(question).toHaveCount(0);
  await expect(home.getByRole("button", { name: "Remove memo.txt" })).toHaveCount(0);
  expect((await asked(page)).some((a) => a.request.op === "confirm")).toBe(false);
  expect((await asked(page)).some((a) => a.request.op === "discard" && a.request.id === pendingId)).toBe(true);
  await addFiles.click();
  await question.getByRole("button", { name: en["attach.outside_confirm_attach_single"], exact: true }).click();
  await expect(input).toBeFocused();
  await expect(question).toHaveCount(0);
  await expect(home.getByRole("button", { name: "Remove memo.txt" })).toBeVisible();
  const confirm = (await asked(page)).find((call) => call.request.op === "confirm")!;
  expect(confirm.request).toEqual({ op: "confirm", id: pendingId });
  await answerWith(page, found([], { files: [picture] }));
  await addFiles.click();
  await expect(home.getByRole("button", { name: "Remove receipt.png" })).toBeVisible();

  bridge.holdPrompt = true;
  await page.locator("#home-input").fill("Check this receipt");
  await page.locator("#home-input").press("Enter");
  await expect.poll(() => prompts(bridge.sent).length).toBe(1);
  expect(bridge.managed.find((msg) => msg.type === "create")).toMatchObject({ attachment_draft: confirm.scope });
  const prompt = prompts(bridge.sent)[0]!;
  expect(prompt).toMatchObject({ file_ids: [textId, id], text: expect.stringContaining('- "notes.txt"') });
  expect(prompt.text).not.toContain("receipt.png");
  expect(prompt.text).not.toContain("memo.txt");
  const failure: PromptFileFailure = { rule: "secret_content", index: 1 };
  bridge.push({ type: "prompt_file_refused", prompt_id: prompt.prompt_id, ...failure });
  const refused = page.locator("[data-not-sent]");
  await expect(refused).toContainText("Check this receipt");
  await refused.getByRole("button", { name: "Put in message box" }).click();
  const composer = page.locator("[data-composer]:visible");
  await expect(composer.locator("textarea")).toHaveValue("Check this receipt");
  await expect(composer.getByRole("button", { name: "Remove receipt.png" })).toBeVisible();
  await expect(composer.getByRole("button", { name: "Remove notes.txt" })).toBeVisible();
  expect(prompts(bridge.sent)).toHaveLength(1);
});

test("a text-only model blocks picture sends until a picture-capable model is chosen", async ({ page }) => {
  const bridge = await start(page, "dark", { models: [
    { id: "agent/claude-sonnet-5", provider: "claude_code", pictures: false },
    { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt", pictures: true },
  ] });
  const home = page.locator("[data-home]");
  const input = page.locator("#home-input");
  const id = "c".repeat(32);
  await answerWith(page, found([], { files: [{ name: "diagram.png", nameOnly: false, id, size: 100, width: 24, height: 16, preview: false }] }));
  await home.getByRole("button", { name: "Add files" }).click();
  await input.fill("Explain the diagram");
  const warning = home.getByRole("status", { name: "This model can't look at pictures", exact: true });
  await expect(warning).toBeVisible();
  await expect(warning.locator("p")).toHaveText("agent/claude-sonnet-5 can't see pictures. Switch to a model that can, or remove the picture.");
  const send = home.getByRole("button", { name: "Send", exact: true });
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await expect(send).toHaveAccessibleDescription("This model can't look at pictures");
  await input.press("Enter");
  expect(bridge.managed.filter((frame) => frame.type === "create")).toHaveLength(0);
  await axe(page, "model warning");
  await warning.getByRole("button", { name: "Choose model" }).click();
  await expect(page.getByRole("radiogroup")).toBeVisible();
  await page.getByText("Can see pictures", { exact: false }).click();
  await expect(warning).toHaveCount(0);
  await expect(home.getByRole("button", { name: "Remove diagram.png" })).toBeVisible();
  await input.press("Enter");
  await expect.poll(() => prompts(bridge.sent).length).toBe(1);
  expect(prompts(bridge.sent)[0]).toMatchObject({ text: "Explain the diagram", file_ids: [id] });
});

test("pasting an image sends raw bytes, and the sent picture opens larger from the chat", async ({ page }) => {
  const bridge = await start(page, "dark");
  const id = "b".repeat(32);
  const bytes = Buffer.from(await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 2400;
    canvas.height = 1600;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "navy";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!), "image/png"));
    return Array.from(new Uint8Array(await png.arrayBuffer()));
  }));
  await answerWith(page, found([], { files: [{ name: "Clipboard image", nameOnly: false, id, size: bytes.length, width: 2400, height: 1600, preview: true }] }));
  await page.route("**/prompt-picture/session", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers().authorization).toMatch(/^Bearer \S+$/);
    await route.fulfill({ status: 204 });
  });
  await page.route(`**/prompt-picture/${id}`, (route) => route.fulfill({ contentType: "image/png", body: bytes }));
  await page.locator("#home-input").evaluate((input, body) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([new Uint8Array(body)], "not-sent.png", { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, Array.from(bytes));
  await expect.poll(async () => (await asked(page)).find((a) => a.request.op === "paste")?.request.bytes).toEqual(Array.from(bytes));
  const preview = page.getByRole("button", { name: "Preview Clipboard image" });
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2400);
  await preview.click();
  const dialog = page.getByRole("dialog", { name: "Preview Clipboard image" });
  const image = dialog.locator("img");
  await expect(image).toHaveAttribute("src", `/prompt-picture/${id}`);
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2400);
  await expect(dialog.getByText("2400 × 1600 pixels")).toBeVisible();
  expect((await image.boundingBox())!.width).toBeLessThan(page.viewportSize()!.width);
  expect((await image.boundingBox())!.height).toBeLessThan(page.viewportSize()!.height);
  await axe(page, "large picture preview");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(preview).toBeFocused();
  await page.locator("#home-input").fill("Look at this picture");
  await page.locator("#home-input").press("Enter");
  await expect.poll(() => prompts(bridge.sent).length).toBe(1);
  const sentPicture = page.locator('[data-sent-files]').getByRole("button", { name: "Preview Clipboard image" });
  await expect(sentPicture).toBeVisible();
  expect((await sentPicture.boundingBox())!.width).toBeGreaterThan(200);
  await sentPicture.click();
  await expect(dialog.locator("img")).toBeVisible();
});

// The smallest window with everything "Add files" can put above the message box: ten files (some name-only), all four
// refusals, and a card. The box, "Add files" and Send stay on screen and the app frame never scrolls.
const CROWD = found(Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? `invoice-${i}.pdf` : `a rather long report about the month ${i}.txt`)), { pictures: 1, outside: 1, unusable: 1, over: 2 });

async function fits(page: Page, step: string) {
  const composer = page.locator("[data-composer]:visible");
  const parts = { box: composer.locator("textarea"), add: composer.locator("[data-attach]"), send: composer.locator("button.rounded-full, [data-task-action=send]").last() };
  for (const [name, part] of Object.entries(parts)) {
    await expect(part, `${step}: ${name}`).toBeInViewport({ ratio: 1 });
  }
  // Nothing that frames the app has moved; Home's own page is the one thing that may scroll.
  const moved = await composer.evaluate((form) => {
    const out: string[] = [];
    for (let el = form.parentElement; el; el = el.parentElement) if (el.scrollTop !== 0 && !el.matches("[data-home]")) out.push(el.tagName + " " + el.className);
    return out;
  });
  expect(moved, `${step}: scrolled`).toEqual([]);
}
const LINES = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");

for (const lang of ["en", "th"] as const) {
  test.describe(`${lang}: a crowded message box at 960x640`, () => {
    test.beforeEach(async ({ page }) => { await page.addInitScript((code) => localStorage.setItem("lang", code), lang); });

    test("on Home, alone and under a not-sent card", async ({ page }) => {
      const bridge = await start(page, "light");
      const add = page.locator("[data-home] [data-attach]");
      await answerWith(page, CROWD);
      await add.click();
      await expect(page.locator("[data-attach-notice]")).toHaveCount(4);
      await page.locator("#home-input").fill(LINES);
      await fits(page, "Home");
      await axe(page, "crowded Home");
      // Every notice's close button can be reached by keyboard: focus scrolls it into its area.
      for (const close of await page.locator("[data-attach-dismiss]").all()) {
        await close.focus();
        await expect(close).toBeInViewport({ ratio: 1 });
      }
      // A first message whose task vanishes leaves its card above a second crowd.
      bridge.failStart = "plain";
      await page.locator("#home-input").press("Enter");
      // The card is first on the failed task's own view; once the task is gone it is on Home.
      await expect(page.locator("[data-not-sent]")).toBeVisible();
      bridge.manage({ type: "snapshot", tasks: [], recent_folders: ["~/Downloads"], sandbox_choice: true });
      await page.locator('[data-task-action="new"]').first().click();
      await expect(page.locator("[data-not-sent]")).toBeVisible();
      await add.click();
      await expect(page.locator("[data-attach-notice]")).toHaveCount(4);
      await page.locator("#home-input").fill(LINES);
      await fits(page, "Home with a not-sent card");
    });

    test("in a task that could not start, with its not-sent card", async ({ page }) => {
      const bridge = await start(page, "light");
      await answerWith(page, CROWD);
      await page.locator("[data-home] [data-attach]").click();
      bridge.failStart = "plain";
      await page.locator("#home-input").fill("Plan my folder");
      await page.locator("#home-input").press("Enter");
      await expect(page.locator("[data-not-sent]")).toBeVisible();
      await fits(page, "failed task with a not-sent card");
    });
  });
}

// A waiting approval: whatever is in the message box and above it, the command and both answers are on screen.
const LONG = `bash: ${JSON.stringify({ command: Array.from({ length: 30 }, (_, i) => `mkdir -p reports/2026-${i}`).join(" && ") })}`;

async function answersInView(page: Page, step: string, command: string) {
  const card = page.locator("[data-approval-card]");
  const box = card.locator("[data-command-box]");
  await expect(box, `${step}: command`).toBeInViewport({ ratio: 1 });
  await expect(box, `${step}: command text`).toContainText(command);
  const answers = card.locator("[data-approval-answers] button");
  await expect(answers, step).toHaveCount(2);
  for (const answer of await answers.all()) {
    await expect(answer, `${step}: answer`).toBeInViewport({ ratio: 1 });
    // Nothing lies over it either.
    await expect.poll(() => answer.evaluate((button) => {
      const { left, right, top, bottom } = button.getBoundingClientRect();
      return [[left + 2, (top + bottom) / 2], [(left + right) / 2, (top + bottom) / 2], [right - 2, (top + bottom) / 2]].every(([x, y]) => button.contains(document.elementFromPoint(x!, y!)));
    }), `${step}: answer covered`).toBe(true);
  }
}

// With and without a change of model waiting behind the reply: its line is above the message box too.
for (const queued of [false, true]) for (const lang of ["en", "th"] as const) {
  for (const width of [960, 1280]) {
    for (const height of [640, 699, 701, 720, 800]) {
      test(`${lang} ${width}x${height}: a waiting approval is never hidden by the message box${queued ? ", with a model change queued" : ""}`, async ({ page }) => {
        await page.addInitScript((code) => localStorage.setItem("lang", code), lang);
        const bridge = await start(page, "light");
        await page.setViewportSize({ width, height });
        bridge.holdTurn = true;
        await page.locator("#home-input").fill("Plan my folder");
        await page.locator("#home-input").press("Enter");
        await expect.poll(() => prompts(bridge.sent).length).toBe(1);
        const change = page.locator("[data-model-status] p").first();
        if (queued) {
          bridge.push({
            type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt", skills: 0, connectors: 0,
            switch_from: "chatgpt-codex/gpt-6.2", switch_pending: [{ request: "r1", model: "chatgpt-codex/gpt-6.2-sol" }],
          });
          await expect(change).toContainText("gpt-6.2-sol");
        }
        const composer = page.locator("[data-composer]:visible");
        const draft = composer.locator("textarea");
        const list = composer.locator("[data-attached] ul");
        const notices = page.locator("[data-attach-notice]");
        await expect(composer.locator("[data-attach]")).toBeEnabled();
        await answerWith(page, CROWD);
        await composer.locator("[data-attach]").click();
        await expect(notices).toHaveCount(4);
        await draft.fill(LINES);
        const asked = (id: string, action: string) => bridge.push({ type: "approval_asked", id, nonce: `n-${id}`, tool: "bash", action, action_masked: false, reason: "r" });
        const answered = (id: string) => bridge.push({ type: "approval_resolved", id, decision: "reject", error: null });

        asked("a1", 'bash: {"command":"mkdir -p 2026-01"}');
        await expect(list).toBeHidden();
        await expect(notices.first()).toBeHidden();
        await expect(composer.locator("[data-file-count]")).toBeVisible();
        await answersInView(page, "short command", "mkdir -p 2026-01");
        if (queued) await expect(change).toBeInViewport({ ratio: 1 });
        // The person was typing: they still are, in a box of at most two rows.
        await expect(draft).toBeFocused();
        expect((await draft.boundingBox())!.height).toBeLessThanOrEqual(53);
        await fits(page, "approval waiting");
        answered("a1");
        await expect(list).toBeVisible();
        await expect(notices).toHaveCount(4);
        await expect(notices.first()).toBeVisible();
        await expect(draft).toHaveValue(LINES);
        await expect(draft).toBeFocused();
        await expect(composer.locator("[data-file]")).toHaveCount(10);

        // Focus on something the card hides goes to the message box, not to the page.
        const hidden = width === 960 ? composer.locator("[data-file-remove]").first() : page.locator("[data-attach-dismiss]").first();
        await hidden.focus();
        // The change failing while an approval waits is one line too.
        if (queued) bridge.push({ type: "model_switch_result", code: "build_failed", request: "r1" });
        asked("a2", LONG);
        await expect(draft).toBeFocused();
        if (queued) {
          await expect(change).toBeInViewport({ ratio: 1 });
          await expect(page.locator("[data-model-status] button")).toHaveCount(0);
        }
        await answersInView(page, "long command", "mkdir -p reports/2026-0");
        if (width === 960 && height === 640) await axe(page, "approval waiting");
      });
    }
  }
}

test("plain web has no Add files button", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await expect(page.locator("#home-input")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add files" })).toHaveCount(0);
});
