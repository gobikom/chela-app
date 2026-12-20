import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import type { PreferenceLanguage } from "../bridge/management";
import en from "./en.json";
import th from "./th.json";
import ja from "./ja.json";
import zhHans from "./zh-Hans.json";

export const resources = {
  en: { translation: en },
  th: { translation: th },
  ja: { translation: ja },
  "zh-Hans": { translation: zhHans },
} as const;

// A registered catalogue is only offered once it is complete.
export const OFFERED: readonly PreferenceLanguage[] = ["en", "th", "ja", "zh-Hans"];
export const isOffered = (value: unknown): value is PreferenceLanguage => OFFERED.some((lang) => lang === value);

/** The in-session cache read at start-up. Storage can be blocked: the switch still works, it just is not remembered. */
export function rememberLanguage(code: PreferenceLanguage) {
  if (!isOffered(code)) return;
  try {
    localStorage.setItem("lang", code);
  } catch {
    // Not remembered.
  }
}

/** The host holds no language: the cache must not keep one from before. */
export function forgetLanguage() {
  try {
    localStorage.removeItem("lang");
  } catch {
    // Not remembered either way.
  }
}

const saved = (() => {
  try {
    return localStorage.getItem("lang");
  } catch {
    return null;
  }
})();

void i18n.use(initReactI18next).init({
  resources,
  lng: isOffered(saved) ? saved : "en", // English is the default
  fallbackLng: "en",
  returnEmptyString: false,
  interpolation: { escapeValue: false },
});

const syncLang = (lang: string) => {
  if (typeof document !== "undefined") document.documentElement.lang = lang;
};
syncLang(i18n.language);
i18n.on("languageChanged", syncLang);

export default i18n;
