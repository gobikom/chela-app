// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { plainText } from "../i18n/plain";
import { plusButton } from "../test/header";
import { BOT_PRESET_IDS } from "../bots/presets";
import { FIRST, managedBots } from "../test/bots-app";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const dialog = () => screen.getByRole("dialog");
const newBot = () => document.querySelector<HTMLElement>("[data-bot-new]")!;
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const card = (name: string | RegExp) => within(dialog()).getByRole("button", { name });
const field = (name: string | RegExp) => within(dialog()).getByRole("textbox", { name });

it("G1: New bot opens the gallery with 6 cards and focuses the first", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await user.click(newBot());
  expect(dialog()).toHaveAccessibleName(en["bots.preset_title"]);
  const list = within(dialog()).getByRole("list", { name: en["bots.preset_group"] });
  const cards = within(list).getAllByRole("button");
  expect(cards).toHaveLength(6);
  expect(cards[0]).toHaveFocus();
  expect(sent("bots")).toHaveLength(0);
});

it("G2: picking Accounting pre-fills the form, in Thai too, and sends nothing", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await user.click(newBot());
  await user.click(card(new RegExp(en["bots.preset.accounting.title"])));
  expect(dialog()).toHaveAccessibleName(en["bots.form_title_new"]);
  expect(field(/^Name/)).toHaveValue(en["bots.preset.accounting.name"]);
  expect(field(/^What it helps with/)).toHaveValue(en["bots.preset.accounting.role"]);
  expect(field(/^Rules/)).toHaveValue(en["bots.preset.accounting.rules"]);
  expect(field(/^What to call you/)).toHaveValue("");
  expect(within(dialog()).getByRole("radio", { name: "🧾" })).toBeChecked();
  expect(sent("bots")).toHaveLength(0);
  expect(sent("create")).toHaveLength(0);

  cleanup();
  await i18n.changeLanguage("th");
  const thai = userEvent.setup();
  managedBots({ bots: [] });
  await thai.click(newBot());
  await thai.click(card(new RegExp(`^${escapeRe(plainText(th["bots.preset.accounting.title"]))}`)));
  expect(within(dialog()).getByDisplayValue(th["bots.preset.accounting.role"])).toBeVisible();
  expect(within(dialog()).getByDisplayValue(th["bots.preset.accounting.rules"])).toBeVisible();
});

it("G3: Back returns to the gallery, and another pick shows its own values", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  await user.click(card(new RegExp(en["bots.preset.accounting.title"])));
  await user.type(field(/^What to call you/), "Somchai");
  await user.click(within(dialog()).getByRole("button", { name: en["bots.back"] }));
  expect(dialog()).toHaveAccessibleName(en["bots.preset_title"]);
  await user.click(card(new RegExp(en["bots.preset.documents.title"])));
  expect(field(/^Name/)).toHaveValue(en["bots.preset.documents.name"]);
  expect(field(/^What it helps with/)).toHaveValue(en["bots.preset.documents.role"]);
  expect(field(/^What to call you/)).toHaveValue("");
});

it("G4: Start blank opens an empty form with a Back button", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  await user.click(card(new RegExp(en["bots.preset.blank.title"])));
  expect(field(/^Name/)).toHaveValue("");
  expect(field(/^What it helps with/)).toHaveValue("");
  expect(field(/^Rules/)).toHaveValue("");
  expect(within(dialog()).getByRole("button", { name: en["bots.back"] })).toBeVisible();
});

it("G5: Escape and Cancel close the gallery with nothing saved", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await user.click(newBot());
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(newBot());
  await user.click(within(dialog()).getByRole("button", { name: en["bots.cancel"] }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(sent("bots")).toHaveLength(0);
  expect(sent("create")).toHaveLength(0);
});

it("#426: Escape closes the gallery when focus fell to the page body after a click", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  const opener = newBot();
  await user.click(opener);
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("G6: Escape on the pre-filled form closes everything", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  await user.click(card(new RegExp(en["bots.preset.tidy.title"])));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
});

const stops = () => within(dialog()).getAllByRole("button");

it("G7: Tab past the last control wraps to the first stop, and Shift+Tab from the first wraps to the last", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  const all = stops();
  const first = all[0]!; // the dialog's X close button precedes the cards in tab order
  const last = all[all.length - 1]!;
  expect(last).toHaveAccessibleName(en["bots.cancel"]);
  expect(all[1]).toHaveAttribute("data-preset");
  first.focus();
  await user.tab({ shift: true });
  expect(last).toHaveFocus();
  await user.tab();
  expect(first).toHaveFocus();
  await user.tab();
  expect(all[1]).toHaveFocus();
});

it("G8: Escape while composing (IME) does not close the gallery", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  fireEvent.keyDown(document.activeElement!, { key: "Escape", isComposing: true });
  expect(dialog()).toBeVisible();
  fireEvent.keyDown(document.activeElement!, { key: "Escape", keyCode: 229 });
  expect(dialog()).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("G9: the page behind is inert while the gallery is open and live again after a pick or a close", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  const behind = () => Array.from(document.body.children).filter((el) => !el.contains(dialog()));
  await user.click(newBot());
  expect(behind().length).toBeGreaterThan(0);
  for (const el of behind()) expect(el).toHaveAttribute("inert");
  await user.keyboard("{Escape}");
  expect(document.querySelectorAll("[inert]")).toHaveLength(0);
  await user.click(newBot());
  await user.click(card(new RegExp(en["bots.preset.blank.title"])));
  // The form takes over the same job; closing it must leave nothing inert.
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.querySelectorAll("[inert]")).toHaveLength(0);
});

it("G10: focus returns to New bot after Escape and after Cancel", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  await user.keyboard("{Escape}");
  expect(newBot()).toHaveFocus();
  await user.click(newBot());
  await user.click(within(dialog()).getByRole("button", { name: en["bots.cancel"] }));
  expect(newBot()).toHaveFocus();
});

it("G10b: focus returns to New bot when the click did not focus it (WebKit), by Escape, Cancel and Start blank", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  const cardButton = () => document.querySelector<HTMLElement>("[data-bot-new-card]")!;
  for (const opener of [newBot, cardButton]) {
    document.getElementById("home-input")!.focus();
    // jsdom's fireEvent.click moves no focus, like a WebKit click.
    fireEvent.click(opener());
    expect(dialog()).toBeVisible();
    await user.keyboard("{Escape}");
    expect(opener()).toHaveFocus();
    document.getElementById("home-input")!.focus();
    fireEvent.click(opener());
    await user.click(card(new RegExp(en["bots.preset.blank.title"])));
    await user.click(within(dialog()).getByRole("button", { name: en["bots.cancel"] }));
    expect(opener()).toHaveFocus();
  }
});

it("G10c: Edit from the ⋯ menu returns focus to the ⋯ button on Escape, although the menu item unmounted", async () => {
  const user = userEvent.setup();
  managedBots();
  const menu = document.querySelector<HTMLElement>("[data-bot-menu]")!;
  menu.focus();
  await user.keyboard("{Enter}");
  await user.keyboard("{Enter}");
  expect(dialog()).toHaveAccessibleName(en["bots.form_title_edit"]);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(menu).toHaveFocus();
});

it("G10d: if the edited bot is removed while its form is open, the dialog closes and focus lands on a visible control, not on body", async () => {
  const user = userEvent.setup();
  const { snapshot } = managedBots();
  const menu = document.querySelector<HTMLElement>("[data-bot-menu]")!;
  menu.focus();
  await user.keyboard("{Enter}");
  await user.keyboard("{Enter}");
  expect(dialog()).toHaveAccessibleName(en["bots.form_title_edit"]);
  snapshot({ bots: [] });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // The opener (the ⋯ button) went away with the bot: focus falls back to the current tab, never to body.
  expect(menu.isConnected).toBe(false);
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  const target = document.activeElement as HTMLElement;
  expect(target.isConnected).toBe(true);
  expect(target.closest("[inert]")).toBeNull();
  expect(["tab", "button"]).toContain(target.getAttribute("role") ?? target.tagName.toLowerCase());
});

it("G11: when New bot is blocked the gallery says why and the cards still work", async () => {
  const user = userEvent.setup();
  const tasks = [{ task: FIRST, request: null, phase: "ready" }, { task: "0000000000000002", request: "001122aabbccddee", phase: "ready" }];
  managedBots({ bots: [], tasks });
  await user.click(plusButton());
  await user.click(newBot());
  expect(within(dialog()).getByRole("status")).toHaveTextContent(en["home.full"]);
  await user.click(card(new RegExp(en["bots.preset.blank.title"])));
  expect(dialog()).toHaveAccessibleName(en["bots.form_title_new"]);
});

it("G12: each card is named by its title, description and example together (#413)", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  const button = card(new RegExp(`^${en["bots.preset.accounting.title"]}`));
  expect(button).toHaveAccessibleName(`${en["bots.preset.accounting.title"]} ${en["bots.preset.accounting.desc"]} ${en["bots.preset.accounting.example"]}`);
  expect(button).not.toHaveAccessibleDescription();
});

it("Thai: the gallery, its cards and the form have plain accessible names, without U+200B (#407)", async () => {
  const user = userEvent.setup();
  await i18n.changeLanguage("th");
  managedBots({ bots: [] });
  await user.click(newBot());
  expect(dialog()).toHaveAccessibleName(plainText(th["bots.preset_title"]));
  for (const id of ["accounting", "documents", "translation", "tidy", "drafting"]) {
    const name = plainText(th[`bots.preset.${id}.title` as keyof typeof th]);
    expect(name).not.toContain("\u200b");
    expect(card(new RegExp(`^${escapeRe(name)}`))).toHaveAccessibleName(expect.stringContaining(name));
  }
  await user.click(card(new RegExp(`^${escapeRe(plainText(th["bots.preset.accounting.title"]))}`)));
  expect(dialog()).toHaveAccessibleName(plainText(th["bots.form_title_new"]));
  expect(field(plainText(th["bots.name"]))).toHaveValue(th["bots.preset.accounting.name"]);
  expect(th["bots.preset.accounting.name"]).not.toContain("\u200b");
  // Visible labels give the names; no U+200B reaches them, and Call me carries its localized optional suffix.
  const role = within(dialog()).getByRole("textbox", { name: plainText(th["bots.role"]) });
  expect(role).toHaveAccessibleName(plainText(th["bots.role"]));
  // The suffix sits in an inline span; jsdom's name computation joins it without the leading space a browser keeps.
  const callMeName = `${plainText(th["bots.call_me"])}(${th["bots.optional"]})`;
  const callMe = within(dialog()).getByRole("textbox", { name: callMeName });
  expect(callMe).toHaveAccessibleName(callMeName);
  expect(dialog().textContent).not.toContain("\u200b");
});

it.each([["en", en], ["th", th]] as const)("#413: each gallery card's accessible name contains its title, description and example (%s)", async (lang, strings) => {
  await i18n.changeLanguage(lang);
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  const text = (key: string) => plainText((strings as Record<string, string>)[key]!);
  for (const preset of BOT_PRESET_IDS) {
    const el = dialog().querySelector<HTMLElement>(`[data-preset="${preset}"]`);
    expect(el).not.toBeNull();
    expect(el).toHaveAccessibleName(`${text(`bots.preset.${preset}.title`)} ${text(`bots.preset.${preset}.desc`)} ${text(`bots.preset.${preset}.example`)}`);
  }
  expect(dialog().querySelector<HTMLElement>("[data-preset=blank]")).toHaveAccessibleName(`${text("bots.preset.blank.title")} ${text("bots.preset.blank.desc")}`);
});
