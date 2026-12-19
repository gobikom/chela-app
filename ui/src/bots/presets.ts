import type { TFunction } from "i18next";
import type { BotPresetDraft } from "../layout/BotForm";

/** The ready-made bots in the new-bot gallery (#356 PR-2). "Start blank" is not one of them: the picker draws it apart. */
export const BOT_PRESET_IDS = ["accounting", "documents", "translation", "tidy", "drafting"] as const;
export type BotPresetId = (typeof BOT_PRESET_IDS)[number];

/** Each emoji must be one of `BOT_EMOJI`. */
export const BOT_PRESET_EMOJI: Record<BotPresetId, string> = {
  accounting: "🧾", documents: "📄", translation: "🌐", tidy: "🗂️", drafting: "✍️",
};

/**
 * The answers a preset pre-fills, in the app's language. Fixed app text only: it never saves or starts anything, and
 * `callMe` is left for the person. Every preset only promises work on files inside the bot's own folder.
 */
export function presetDraft(id: BotPresetId, t: TFunction): Required<Omit<BotPresetDraft, "callMe">> {
  const key = (field: string) => `bots.preset.${id}.${field}`;
  return {
    name: t(key("name")), emoji: BOT_PRESET_EMOJI[id],
    role: t(key("role")), personality: t(key("personality")), rules: t(key("rules")),
  };
}
