import { useTranslation } from "react-i18next";

const LANGS = [
  { code: "en", name: "English" },
  { code: "th", name: "ไทย" },
] as const;

/** Header language choice (EN/TH). Changes the live i18next instance only: no remount, no connection effect. */
export function LanguageSwitch() {
  const { t, i18n } = useTranslation();
  const current = i18n.language === "th" ? "th" : "en";
  return (
    <select
      aria-label={t("lang.label")}
      value={current}
      onChange={(e) => {
        const lang = e.target.value === "th" ? "th" : "en";
        void i18n.changeLanguage(lang);
        try {
          localStorage.setItem("lang", lang);
        } catch {
          // Storage can be blocked: the switch still works for this session, it just is not remembered.
        }
      }}
      className="mx-3 my-1 self-center rounded-md border border-control bg-panel px-2 py-1 text-sm"
    >
      {LANGS.map((l) => (
        <option key={l.code} value={l.code}>
          {l.name}
        </option>
      ))}
    </select>
  );
}
