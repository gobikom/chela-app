import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./en.json";
import th from "./th.json";

export const resources = { en: { translation: en }, th: { translation: th } } as const;

const saved = (() => {
  try {
    return localStorage.getItem("lang");
  } catch {
    return null;
  }
})();

void i18n.use(initReactI18next).init({
  resources,
  lng: saved === "th" ? "th" : "en", // English is the default
  fallbackLng: "en",
  interpolation: { escapeValue: false },
});

export default i18n;
