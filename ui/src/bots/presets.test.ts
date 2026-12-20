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
    // The Thai title may carry U+200B line-break hints (#407); the saved name never does.
    expect(resources[`bots.preset.${id}.name`]).toBe(resources[`bots.preset.${id}.title`]?.replaceAll("\u200b", ""));
    expect(resources[`bots.preset.${id}.name`]).not.toContain("\u200b");
  }
});

/** Per-locale words that would promise sending, posting or web work; allowed only (negated) in drafting.rules. */
const DENY: Record<string, RegExp> = {
  en: /\b(send|post|publish|upload|browse|internet|website)\b/i,
  th: /ส่ง|โพสต์|ค้นเว็บ|อินเทอร์เน็ต/,
  ja: /送信|投稿|ウェブ|インターネット/,
  "zh-Hans": /发送|发布|网页|互联网/,
};
const NEGATION: Record<string, RegExp> = { en: /\bnever\b/i, th: /ไม่/, ja: /しない|しません|ない/, "zh-Hans": /不/ };

it.each(Object.entries(LOCALES))("P2: %s presets never promise sending, posting or web work", (lang, resources) => {
  const deny = DENY[lang]!;
  for (const id of BOT_PRESET_IDS) {
    const draft = presetDraft(id, translate(resources));
    const texts = id === "drafting" ? [draft.role, draft.personality] : [draft.role, draft.personality, draft.rules];
    for (const text of texts) expect(text, `${lang}/${id}`).not.toMatch(deny);
  }
  // The drafting rules may name the action, but only to rule it out.
  expect(presetDraft("drafting", translate(resources)).rules).toMatch(NEGATION[lang]!);
});
