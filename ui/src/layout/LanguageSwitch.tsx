import { useTranslation } from "react-i18next";
import type { PreferenceLanguage } from "../bridge/management";
import { OFFERED, isOffered } from "../i18n";
import { usePreferences } from "./preferences";

const LANGS = OFFERED;
const ENDONYM = { en: "English", th: "ภาษาไทย", ja: "日本語", "zh-Hans": "简体中文" };
const CARDS = LANGS.map((code) => ({ code, big: ENDONYM[code] }));
const LABEL_KEY = {
  en: "settings.lang_en",
  th: "settings.lang_th",
  ja: "settings.lang_ja",
  "zh-Hans": "settings.lang_zh_hans",
} as const;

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

/** Settings uses a native dropdown; the onboarding cards keep their own presentation. */
export function LanguageSwitch({ variant = "select", persist = true }: { variant?: "select" | "cards"; persist?: boolean }) {
  const { t, i18n } = useTranslation();
  const change = useLanguageChange(persist);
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
    <div className="relative">
      <select
        aria-label={t("lang.label")}
        value={current}
        onChange={(event) => {
          const code = LANGS.find((lang) => lang === event.currentTarget.value);
          if (code) change(code);
        }}
        className="min-h-[34px] min-w-[120px] cursor-pointer appearance-none rounded-md border border-control bg-ctl py-1 pe-8 ps-3 text-sm text-fg hover:bg-ctl-h"
      >
        {LANGS.map((code) => <option key={code} lang={code} value={code}>{t(LABEL_KEY[code])}</option>)}
      </select>
      <svg aria-hidden="true" className="pointer-events-none absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="m4 6 4 4 4-4" />
      </svg>
    </div>
  );
}
