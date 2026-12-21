import { useCallback, useId, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { applyAppearance, currentTextSize, currentTheme, TEXT_SIZES, THEMES, type TextSize, type Theme } from "../appearance";
import { Segmented } from "../ui/Segmented";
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
    <Segmented kind="radio" name={name} value={current} onChange={change} data-pref-control="theme" aria-labelledby={labelledBy} aria-describedby={describedBy} fill className="ms-auto shrink-0"
      options={THEMES.map((theme) => ({ value: theme, label: t(`settings.theme_${theme}`) }))} />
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
      <Segmented kind="radio" name={name} value={current} onChange={change} data-pref-control="textSize" aria-labelledby={labelledBy} aria-describedby={describedBy} fixed
        options={TEXT_SIZES.map((size) => ({ value: size, label: size.toUpperCase(), ariaLabel: t(`settings.text_${size}`) }))} />
    </div>
  );
}
