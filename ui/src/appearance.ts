export const THEMES = ["dark", "light", "system"] as const;
export const TEXT_SIZES = ["s", "m", "l"] as const;
export type Theme = (typeof THEMES)[number];
export type TextSize = (typeof TEXT_SIZES)[number];

export function currentTextSize(): TextSize {
  return TEXT_SIZES.find((size) => size === document.documentElement.dataset.textSize) ?? "m";
}

type Appearance = { theme: Theme | null; size: TextSize | null };

/** Without a desktop launch choice the browser follows the OS. */
export function currentTheme(): Theme {
  return THEMES.find((theme) => theme === document.documentElement.dataset.theme) ?? "system";
}

/** Read the launch appearance without consuming the fragment (the token reader does that). */
export function readAppearance(hash: string): Appearance {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const theme = params.get("th");
  const size = params.get("ts");
  return {
    theme: THEMES.find((allowed) => allowed === theme) ?? null,
    size: TEXT_SIZES.find((allowed) => allowed === size) ?? null,
  };
}

/** A missing property leaves it alone; null clears it so the default can take over. */
export function applyAppearance({ theme, size }: Partial<Appearance>): void {
  const { dataset } = document.documentElement;
  if (theme === null) delete dataset.theme;
  else if (theme !== undefined) dataset.theme = theme;
  if (size === null) delete dataset.textSize;
  else if (size !== undefined) dataset.textSize = size;
}
