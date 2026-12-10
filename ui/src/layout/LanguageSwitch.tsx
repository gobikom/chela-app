import { useTranslation } from "react-i18next";
import { usePreferences } from "./preferences";

const LANGS = [
  { code: "en", name: "English" },
  { code: "th", name: "ไทย" },
] as const;
const CARDS = [
  { code: "en", big: "English" },
  { code: "th", big: "ภาษาไทย" },
] as const;

/** The in-session cache read at start-up (i18n/index.ts). Storage can be blocked: the switch still works, it just is not remembered. */
export function rememberLanguage(code: "en" | "th") {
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
  return (code: "en" | "th") => {
    i18n.changeLanguage(code).catch((error: unknown) => console.warn("language change failed", error));
    if (persist) rememberLanguage(code);
    preferences?.change({ language: code });
  };
}

/** Language choice (EN/TH) as a segmented pair of native radios. Changes the live i18next instance only: no remount, no connection effect. */
export function LanguageSwitch({ variant = "segmented", persist = true }: { variant?: "segmented" | "cards"; persist?: boolean }) {
  const { t, i18n } = useTranslation();
  const change = useLanguageChange(persist);
  const current = i18n.language === "th" ? "th" : "en";
  if (variant === "cards") {
    // The first-run step 0: two big radios, each in its own language. The label is bilingual on purpose.
    return (
      <div role="radiogroup" aria-label="Language / ภาษา" className="flex flex-col gap-2">
        {CARDS.map((l) => (
          <label
            key={l.code}
            lang={l.code}
            className="flex min-h-[62px] cursor-pointer items-center gap-3 rounded-[14px] border border-line bg-card px-3.5 py-3 text-sm motion-safe:transition-colors hover:border-line2 has-[:checked]:border-accent has-[:checked]:shadow-[0_0_22px_-8px_rgba(34,211,238,.35)] has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent"
          >
            <input type="radio" name="lang" value={l.code} checked={current === l.code} onChange={() => change(l.code)} className="peer sr-only" />
            <span aria-hidden="true" className="grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-accent peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-accent" />
            <span className="min-w-0">
              <span className="block text-[15px] font-semibold">{l.big}</span>
              <span className="block text-muted">{t("welcome.lang_use", { lng: l.code })}</span>
            </span>
          </label>
        ))}
      </div>
    );
  }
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
