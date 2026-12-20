import { Fragment } from "react";

/**
 * Renders th.json's U+200B line-break hints (#407) as <wbr />, so the DOM text has no invisible characters: the visible
 * text equals the accessible name, copy/paste is clean, and the browser still gets the same break opportunities.
 */
export function BreakHints({ text }: { text: string }) {
  const parts = text.split("\u200b");
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>
      ))}
    </>
  );
}
