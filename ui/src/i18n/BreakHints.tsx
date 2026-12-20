import { Fragment } from "react";

/**
 * Renders th.json's U+200B line-break hints (#407) as <wbr />, so the DOM text has no invisible characters: the visible
 * text equals the accessible name, copy/paste is clean, and the browser still gets the same break opportunities.
 * Everything sits in ONE inline <span>: directly inside a flex/grid parent every text run and <wbr> would otherwise become
 * its own item (visible gaps, broken wrapping), so the hints stay in inline text flow wherever this is used.
 */
export function BreakHints({ text }: { text: string }) {
  const parts = text.split("\u200b");
  return (
    <span>
      {parts.map((part, index) => (
        <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>
      ))}
    </span>
  );
}
