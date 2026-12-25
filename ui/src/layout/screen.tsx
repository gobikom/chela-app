import type { ReactNode, Ref } from "react";

export const SECTION = "lbl mb-2 mt-8";
export const NOTE = "mt-2 text-sm text-muted";

/**
 * The task runs on a Claude Code model: chela's own agents and per-turn skills are not available there (skills come from Claude Code;
 * chela#536 tracks the engine side). One check for the Agents page, the Skills page and the chat's skill picker, so they cannot drift.
 */
export const onClaudeCodeModel = (info: { provider: string } | null | undefined): boolean => info?.provider === "claude_code";

/**
 * Page frame (v6 `.pagewrap` / `.page`): a column that scrolls on its own, a 900px page with the title and its one-line
 * intro, then the page's tabs. The app body never scrolls; this does.
 */
export function Page({ title, intro, heading, children }: {
  title: string; intro?: string; heading: Ref<HTMLHeadingElement>; children: ReactNode;
}) {
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto">
      <div className="mx-auto flex w-full max-w-[900px] flex-col gap-[22px] px-9 pb-16 pt-7">
        <div className="flex min-w-0 flex-col">
          <h1 ref={heading} tabIndex={-1} className="h1 outline-none">{title}</h1>
          {intro && <span className="text-13 text-muted">{intro}</span>}
        </div>
        {children}
      </div>
    </div>
  );
}
