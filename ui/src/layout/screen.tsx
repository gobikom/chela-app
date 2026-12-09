import type { ReactNode } from "react";

export const SECTION = "mb-2 mt-8 text-xs font-semibold uppercase tracking-wide text-muted";
export const NOTE = "mt-2 text-sm text-muted";
export const BOX = "rounded-md border border-line bg-panel px-4 py-3 text-sm";

/** Scrollable read-only screen frame shared by Skills, Instructions and Connectors. */
export function Screen({ title, intro, heading, children }: {
  title: string; intro: string; heading: React.Ref<HTMLHeadingElement>; children: ReactNode;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[780px] px-6 py-8">
        <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold outline-none">{title}</h1>
        <p className="mt-1 text-sm text-muted">{intro}</p>
        {children}
      </div>
    </div>
  );
}
