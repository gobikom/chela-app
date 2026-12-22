import type { Provider } from "../protocol";

// A small tile with the first letter of an AI service, drawn beside a model name (#467). It is decoration: the service is also named in
// words next to it. The letter is drawn by CSS from `data-letter`, not DOM text: the chip's name already says the service, and a visible
// letter that is not in that name fails WCAG 2.5.3 (Label in Name). Tokens only (the accent tint and `accent-t`, contrast-tested);
// per-service colours are not here. Inside a `group` that is `aria-disabled` the tile goes flat, like the rest of the chip. `className` is layout only.
const TILE = "grid size-4 shrink-0 place-items-center rounded-sm bg-accent/[.12] font-mono text-icon-10 font-extrabold text-accent-t group-aria-disabled:bg-transparent group-aria-disabled:text-current after:content-[attr(data-letter)]";

/** The letter of each service, one table for the composer chip and Settings (so a service never shows two letters). */
export const PROVIDER_LETTER: Record<Provider, string> = {
  claude_code: "C", chatgpt: "G", grok: "X", anthropic: "A", openai: "O", zai: "Z", deepseek: "D", opencode: "Oc", other: "+",
};

/** The class list of a ProviderTile, for a tile that owns its element. */
export function providerTileClasses(className = ""): string {
  return `${TILE} ${className}`;
}

export function ProviderTile({ letter, className = "" }: { letter: string; className?: string }) {
  return <span aria-hidden="true" data-provider-tile data-letter={letter} className={providerTileClasses(className)} />;
}
