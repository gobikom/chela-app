import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { applyAppearance, currentTheme, THEMES, type Theme } from "../appearance";
import { usePreferences } from "./preferences";

export function ThemeSwitch({ labelledBy, describedBy }: { labelledBy: string; describedBy: string }) {
  const { t } = useTranslation();
  const name = useId();
  const preferences = usePreferences();
  const [localTheme, setLocalTheme] = useState(currentTheme);
  const current = preferences?.theme ?? localTheme;

  function change(theme: Theme) {
    if (preferences) preferences.change({ theme });
    else {
      applyAppearance({ theme });
      setLocalTheme(theme);
    }
  }

  return (
    <div role="radiogroup" aria-labelledby={labelledBy} aria-describedby={describedBy} className="flex gap-0.5 rounded-md border border-control bg-bg p-0.5">
      {THEMES.map((theme) => (
        <label key={theme} className="theme-option cursor-pointer rounded-md border border-transparent px-3 py-1 text-sm text-muted motion-safe:transition-colors hover:text-fg has-[:checked]:border-control has-[:checked]:bg-raised has-[:checked]:font-semibold has-[:checked]:text-fg has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent">
          <input type="radio" name={name} value={theme} checked={current === theme} onChange={() => change(theme)} className="sr-only" />
          <span>{t(`settings.theme_${theme}`)}</span>
        </label>
      ))}
    </div>
  );
}
