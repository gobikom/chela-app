// Debug WebView fixture. The host reads only fixed stages from window.__chelaMulti.
void (async () => {
  const until = async (predicate, budget = 5000) => {
    const end = Date.now() + budget;
    while (Date.now() < end) {
      const value = predicate();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("condition");
  };
  const tabs = () => [...document.querySelectorAll('[role="tab"]')];
  const panel = () => document.querySelector('[role="tabpanel"]:not([hidden])');
  const history = () => panel()?.querySelector('[role="log"]')?.textContent;
  const input = () => panel()?.querySelector("textarea:not(:disabled)");
  const newTask = () => document.querySelector('[data-task-action="new"]:not(:disabled)');
  const startButton = () => document.querySelector('[role="dialog"] [data-task-action="create"]:not(:disabled)');
  const setInput = (field, text) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const send = async (text, reply) => {
    setInput(await until(input), text);
    const button = await until(() => Array.from(panel().querySelectorAll("button"))
      .find((element) => element.textContent.trim() === "Send" && !element.disabled));
    button.click();
    await until(() => history()?.includes(reply));
  };
  const createWhileKeeping = async (id) => {
    (await until(newTask)).click();
    // "+" opens the start dialog: the first recent folder (the launch folder) is preselected.
    (await until(startButton)).click();
    const created = await until(() => tabs().length === 2 && tabs().find((tab) => tab.id !== id));
    created.click();
    await until(input);
    return created.id;
  };
  const closeButtons = () => [...document.querySelectorAll('[data-task-action="close"]')];
  const closeFor = (id) => closeButtons()[tabs().findIndex((tab) => tab.id === id)];
  const managementStatus = () => document.querySelector('p[role="status"]')?.textContent;
  const closeHeld = async (target, survivor, readyStatus) => {
    const buttonFor = (id) => closeButtons()[tabs().findIndex((tab) => tab.id === id)];
    (await until(() => {
      const button = buttonFor(target);
      return button && !button.disabled && button;
    })).click();
    await until(() => tabs().length === 2 && buttonFor(target)?.disabled &&
      buttonFor(survivor)?.disabled === false && !newTask() && managementStatus() === readyStatus);
  };

  try {
    await until(() => document.querySelector("main")?.contains(input()) && tabs().length === 1);
    const readyStatus = managementStatus();
    const a = tabs()[0].id;
    if (window.__chelaSmokeNaturalExit === true) {
      await send("ordinary close prompt", "ordinary close reply");
      await until(() => history()?.includes("Queued by Bridge."));
      const b = await createWhileKeeping(a);
      (await until(() => closeFor(a) && !closeFor(a).disabled && closeFor(a))).click();
      await until(() => tabs().length === 1 && tabs()[0].id === b);
      await until(() => document.querySelector('[role="status"][aria-label="Task updates"]')
        ?.textContent.includes("A task closed"));
      await send("live peer prompt", "live peer reply");
      const c = await createWhileKeeping(b);
      await send("natural tail prompt", "natural tail reply");
      const updates = document.querySelector('[role="status"][aria-label="Task updates"]');
      // C has no earlier turn whose completion could satisfy the tail proof.
      await until(() => updates?.textContent.includes("Task stopped") && !input() &&
        panel()?.querySelector('[aria-live="polite"]')?.textContent === "Reply finished." &&
        panel()?.querySelector('[role="alert"]')?.textContent.includes("chela stopped."));
      if (!history()?.includes("natural tail reply")) throw new Error("tail lost");
      (await until(() => closeFor(c) && !closeFor(c).disabled && closeFor(c))).click();
      await until(() => tabs().length === 1 && tabs()[0].id === b);
      (await until(() => closeFor(b) && !closeFor(b).disabled && closeFor(b))).click();
      await until(() => tabs().length === 0);
      window.__chelaMulti = "multi ok";
      return;
    }
    await send("multi A", "reply alpha");
    const firstHistory = history();
    setInput(await until(input), "first task draft");
    const b = await createWhileKeeping(a);
    await send("multi B", "reply beta");
    if (history()?.includes("reply alpha")) throw new Error("history bleed");
    document.getElementById(a).click();
    await until(() => input()?.value === "first task draft" && history() === firstHistory);
    document.getElementById(b).click();

    await closeHeld(a, b, readyStatus); // B stays selected.
    window.__chelaMulti = "close held";
    await until(() => window.__chelaMultiAllowCreate === true, 20000);
    await until(() => tabs().length === 1 && tabs()[0].id === b);
    await send("multi B again", "reply beta again");
    const replacement = await createWhileKeeping(b);
    document.getElementById(b).click();
    await closeHeld(replacement, b, readyStatus);
    window.__chelaMulti = "multi ok";
  } catch {
    window.__chelaMulti = "multi failed";
  }
})();
