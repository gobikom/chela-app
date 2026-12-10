import { useTranslation } from "react-i18next";
import { usePreferences } from "./preferences";

const LANGS = [
  { code: "en", name: "English" },
  { code: "th", name: "ไทย" },
] as const;

/** Changes the language the way the Language switch does: live, remembered, and saved to the host's preferences. */
export function useLanguageChange() {
  const { i18n } = useTranslation();
  const preferences = usePreferences();
  return (code: "en" | "th") => {
    i18n.changeLanguage(code).catch((error: unknown) => console.warn("language change failed", error));
    try {
      localStorage.setItem("lang", code);
    } catch {
      // Storage can be blocked: the switch still works for this session, it just is not remembered.
    }
    preferences?.change({ language: code });
  };
}

/** Language choice (EN/TH) as a segmented pair of native radios. Changes the live i18next instance only: no remount, no connection effect. */
export function LanguageSwitch() {
  const { t, i18n } = useTranslation();
  const change = useLanguageChange();
  const current = i18n.language === "th" ? "th" : "en";
  return (
    <div role="radiogroup" aria-label={t("lang.label")} className="flex gap-0.5 rounded-md border border-control bg-bg p-0.5">
      {LANGS.map((l) => (
        <label
          key={l.code}
          className="cursor-pointer rounded-md border border-transparent px-3 py-1 text-sm text-muted motion-safe:transition-colors hover:text-fg has-[:checked]:border-control has-[:checked]:bg-raised has-[:checked]:font-semibold has-[:checked]:text-fg has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent"
        >
          <input
            type="radio"
            name="lang"
            value={l.code}
            checked={current === l.code}
            onChange={() => change(l.code)}
            className="sr-only"
          />
          <span lang={l.code}>{l.name}</span>
        </label>
      ))}
    </div>
  );
}
