// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { managedBots } from "../test/bots-app";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const dialog = () => screen.getByRole("dialog");
const newBot = () => document.querySelector<HTMLElement>("[data-bot-new]")!;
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
  await thai.click(card(new RegExp(th["bots.preset.accounting.title"])));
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

it("G6: Escape on the pre-filled form closes everything", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await user.click(newBot());
  await user.click(card(new RegExp(en["bots.preset.tidy.title"])));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
});
