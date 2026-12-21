import { useCallback, useId, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { applyAppearance, currentTextSize, currentTheme, TEXT_SIZES, THEMES, type TextSize, type Theme } from "../appearance";
import { usePreferences } from "./preferences";

function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

export function useThemeChange(): { current: Theme; change: (theme: Theme) => void } {
  const preferences = usePreferences();
  // Settings and the palette can both be mounted without a preferences host. Keep them in sync with the document.
  const localTheme = useSyncExternalStore(subscribeTheme, currentTheme);
  const change = useCallback((theme: Theme) => {
    if (preferences) preferences.change({ theme });
    else applyAppearance({ theme });
  }, [preferences]);
  return { current: preferences?.theme ?? localTheme, change };
}

export function ThemeSwitch({ labelledBy, describedBy }: { labelledBy: string; describedBy: string }) {
  const { t } = useTranslation();
  const name = useId();
  const { current, change } = useThemeChange();

  return (
    <div role="radiogroup" data-pref-control="theme" aria-labelledby={labelledBy} aria-describedby={describedBy} className="ms-auto flex shrink-0 gap-0.5 rounded-md bg-seg p-0.5">
      {THEMES.map((theme) => (
        <label key={theme} className="theme-option cursor-pointer whitespace-nowrap rounded-md border border-transparent px-3 py-1 text-sm text-muted hover:text-fg has-[:checked]:bg-seg-pill has-[:checked]:font-semibold has-[:checked]:shadow-pill-edge has-[:checked]:text-seg-pill-fg has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring">
          <input type="radio" name={name} value={theme} checked={current === theme} onChange={() => change(theme)} className="sr-only" />
          <span>{t(`settings.theme_${theme}`)}</span>
        </label>
      ))}
    </div>
  );
}

export function TextSizeSwitch({ labelledBy, describedBy }: { labelledBy: string; describedBy: string }) {
  const { t } = useTranslation();
  const name = useId();
  const preferences = usePreferences();
  const [localSize, setLocalSize] = useState(currentTextSize);
  const current = preferences?.textSize ?? localSize;

  function change(size: TextSize) {
    if (preferences) preferences.change({ textSize: size });
    else {
      applyAppearance({ size });
      setLocalSize(size);
    }
  }

  return (
    <div className="ms-auto flex shrink-0 items-center gap-3">
      {/* The sample comes first so the segmented control ends where every other row's control ends. */}
      <span aria-hidden="true" className="whitespace-nowrap text-13 text-muted">{t("settings.text_preview")}</span>
      <div role="radiogroup" data-pref-control="textSize" aria-labelledby={labelledBy} aria-describedby={describedBy} className="flex gap-0.5 rounded-md bg-seg p-0.5">
        {TEXT_SIZES.map((size) => (
          <label key={size} className="grid h-8 w-9 cursor-pointer place-items-center rounded-md border border-transparent text-sm text-muted hover:text-fg has-[:checked]:bg-seg-pill has-[:checked]:font-semibold has-[:checked]:shadow-pill-edge has-[:checked]:text-seg-pill-fg has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring forced-colors:has-[:checked]:border-[Highlight]">
            <input type="radio" name={name} value={size} checked={current === size} aria-label={t(`settings.text_${size}`)} onChange={() => change(size)} className="sr-only" />
            <span aria-hidden="true">{size.toUpperCase()}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
