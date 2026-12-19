import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { PreferenceLanguage } from "../bridge/management";
import { OFFERED, isOffered } from "../i18n";
import { usePreferences } from "./preferences";

const LANGS = OFFERED;
const ENDONYM = { en: "English", th: "ภาษาไทย", ja: "日本語", "zh-Hans": "简体中文" };
const CARDS = LANGS.map((code) => ({ code, big: ENDONYM[code] }));
/** The in-session cache read at start-up (i18n/index.ts). Storage can be blocked: the switch still works, it just is not remembered. */
export function rememberLanguage(code: PreferenceLanguage) {
  if (!isOffered(code)) return;
  try {
    localStorage.setItem("lang", code);
  } catch {
    // Not remembered.
  }
}

/**
 * Changes the language the way the Language switch does: live, remembered, and saved to the host's preferences.
 * `persist: false` (first-run step 0) switches live in memory only: the Welcome remembers and saves it with Get started or Skip.
 */
export function useLanguageChange(persist = true) {
  const { i18n } = useTranslation();
  const preferences = usePreferences();
  return (code: PreferenceLanguage) => {
    if (!isOffered(code)) return;
    i18n.changeLanguage(code).catch((error: unknown) => console.warn("language change failed", error));
    if (persist) rememberLanguage(code);
    preferences?.change({ language: code });
  };
}

/** Settings uses a segmented radio group like Theme; the onboarding cards keep their own presentation. */
export function LanguageSwitch({ variant = "segmented", persist = true }: { variant?: "segmented" | "cards"; persist?: boolean }) {
  const { t, i18n } = useTranslation();
  const change = useLanguageChange(persist);
  const name = useId();
  const current = LANGS.find((code) => code === i18n.language) ?? "en";
  if (variant === "cards") {
    // The first-run step 0: radios in their own languages. The group label is bilingual on purpose.
    return (
      <div role="radiogroup" aria-label="Language / ภาษา" className="flex flex-col gap-2">
        {CARDS.map((l) => (
          <label
            key={l.code}
            lang={l.code}
            className="flex min-h-[62px] cursor-pointer items-center gap-3 rounded-[14px] border border-line bg-card px-3.5 py-3 text-sm motion-safe:transition-[border-color,box-shadow] hover:border-line2 has-[:checked]:border-accent has-[:checked]:shadow-[0_0_22px_-8px_hsl(var(--accent)/.35)] has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent"
          >
            <input type="radio" name="lang" value={l.code} checked={current === l.code} onChange={() => change(l.code)} className="peer sr-only" />
            <span aria-hidden="true" className="grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-accent peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-accent" />
            <span className="min-w-0">
              <span className="block text-15 font-semibold">{l.big}</span>
              <span className="block text-muted">{t("welcome.lang_use", { lng: l.code })}</span>
            </span>
          </label>
        ))}
      </div>
    );
  }
  return (
    <div role="radiogroup" aria-label={t("lang.label")} className="flex flex-wrap gap-0.5 rounded-md border border-control bg-bg p-0.5">
      {LANGS.map((code) => (
        <label key={code} lang={code} className="theme-option cursor-pointer rounded-md border border-transparent px-3 py-1 text-sm text-muted motion-safe:transition-colors hover:text-fg has-[:checked]:border-control has-[:checked]:bg-raised has-[:checked]:font-semibold has-[:checked]:text-fg has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent forced-colors:has-[:checked]:border-[Highlight]">
          <input type="radio" name={name} value={code} checked={current === code} onChange={() => change(code)} className="sr-only" />
          <span>{ENDONYM[code]}</span>
        </label>
      ))}
    </div>
  );
}
