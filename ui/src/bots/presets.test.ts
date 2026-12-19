import { expect, it } from "vitest";
import { BOT_EMOJI, spoofable } from "../bridge/management";
import en from "../i18n/en.json";
import ja from "../i18n/ja.json";
import th from "../i18n/th.json";
import zh from "../i18n/zh-Hans.json";
import { BOT_PRESET_EMOJI, BOT_PRESET_IDS, presetDraft } from "./presets";
import { BOT_CAPS } from "./setup-prompt";

const LOCALES = { en, th, ja, "zh-Hans": zh } as Record<string, Record<string, string>>;
const length = (text: string) => [...text].length;
/** A stand-in for i18next's `t` over one locale's resources. */
const translate = (resources: Record<string, string>) => ((key: string) => resources[key]) as never;

const CASES = Object.entries(LOCALES).flatMap(([lang, resources]) => BOT_PRESET_IDS.map((id) => [lang, id, resources] as const));

it.each(CASES)("P1: %s / %s pre-fills only valid values", (_lang, id, resources) => {
  const draft = presetDraft(id, translate(resources));
  expect(Object.keys(draft).sort()).toEqual(["emoji", "name", "personality", "role", "rules"]);
  for (const value of Object.values(draft)) expect(typeof value === "string" && value.trim() !== "").toBe(true);
  expect(length(draft.name)).toBeLessThanOrEqual(BOT_CAPS.name);
  expect(length(draft.role)).toBeLessThanOrEqual(BOT_CAPS.role);
  expect(length(draft.personality)).toBeLessThanOrEqual(BOT_CAPS.personality);
  expect(length(draft.rules)).toBeLessThanOrEqual(BOT_CAPS.rules);
  for (const value of [draft.name, draft.role, draft.personality, draft.rules]) expect(spoofable(value)).toBe(false);
  expect((BOT_EMOJI as readonly string[]).includes(draft.emoji)).toBe(true);
  expect(draft.emoji).toBe(BOT_PRESET_EMOJI[id]);
});

it.each(Object.entries(LOCALES))("P1: %s has every chrome and card key, and the card title is the bot's name", (_lang, resources) => {
  for (const key of ["preset_title", "preset_subtitle", "back", "preset_group", "preset.blank.title", "preset.blank.desc"]) expect(resources[`bots.${key}`]?.trim()).toBeTruthy();
  for (const id of BOT_PRESET_IDS) {
    for (const field of ["title", "desc", "example", "name", "role", "personality", "rules"]) expect(resources[`bots.preset.${id}.${field}`]?.trim()).toBeTruthy();
    expect(resources[`bots.preset.${id}.name`]).toBe(resources[`bots.preset.${id}.title`]);
  }
});

it("P2: no English preset promises sending, posting or web work", () => {
  for (const id of BOT_PRESET_IDS) {
    const draft = presetDraft(id, translate(en));
    for (const text of [draft.role, draft.personality, draft.rules]) {
      expect(text.replace("never send or post anything", "")).not.toMatch(/\b(send|post|publish|upload|browse|internet|website)\b/i);
    }
  }
});
