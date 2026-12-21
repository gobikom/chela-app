import type { ReactNode } from "react";

/**
 * A list of names chela sent (skills, connectors). Each name sits in `<bdi dir="ltr">`, so a name never reorders
 * the text around it (rule #21: names are data, never markup or part of a sentence). `note` is a fixed i18n line.
 */
export function NameList({ rows }: { rows: { key: string; name: string; note?: ReactNode }[] }) {
  return (
    <ul className="divide-y divide-row-line overflow-hidden rounded-xl border border-card-line bg-card text-sm">
      {rows.map((row) => (
        <li key={row.key} className="flex items-baseline justify-between gap-4 px-4 py-2">
          <bdi dir="ltr" className="min-w-0 break-all font-mono text-xs text-fg">{row.name}</bdi>
          {row.note && <span className="shrink-0 text-xs text-muted">{row.note}</span>}
        </li>
      ))}
    </ul>
  );
}
