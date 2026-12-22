import type { ReactNode } from "react";
import { FOCUS_INSET } from "../ui/Button";
import { Card } from "../ui/Card";

type Row = { key: string; name: string; note?: ReactNode; /** Makes the whole row a button (Enter and Space open it). */ onOpen?: () => void };

/**
 * A list of names chela sent (skills, connectors). Each name sits in `<bdi dir="ltr">`, so a name never reorders
 * the text around it (rule #21: names are data, never markup or part of a sentence). `note` is a fixed i18n line.
 * A row with `onOpen` is one native button (focus ring inside the row, no gap); `data-row` names it for focus return.
 */
export function NameList({ rows }: { rows: Row[] }) {
  return (
    <Card as="ul" variant="list" size="sm">
      {rows.map((row) => {
        const content = (
          <>
            <bdi dir="ltr" className="min-w-0 break-all font-mono text-xs text-fg">{row.name}</bdi>
            {row.note && <span className="shrink-0 text-xs text-muted">{row.note}</span>}
          </>
        );
        return (
          <li key={row.key}>
            {row.onOpen
              ? <button type="button" data-row={row.key} onClick={row.onOpen} className={`flex w-full items-baseline justify-between gap-4 px-4 py-2 text-start hover:bg-ctl-h ${FOCUS_INSET}`}>{content}</button>
              : <div className="flex items-baseline justify-between gap-4 px-4 py-2">{content}</div>}
          </li>
        );
      })}
    </Card>
  );
}
