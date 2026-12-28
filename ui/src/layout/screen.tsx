import type { ReactNode, Ref } from "react";

export const SECTION = "lbl mb-2 mt-8";
export const NOTE = "mt-2 text-sm text-muted";

/**
 * The task runs on a Claude Code model: chela's own agents are not available there. One check for the Agents page, so it cannot drift.
 * Skills are a separate question: see [`skillsOffered`].
 */
export const onClaudeCodeModel = (info: { provider: string } | null | undefined): boolean => info?.provider === "claude_code";

/**
 * Per-turn skills are not offered on a Claude Code model unless this chela loads them there (chela >= 1.64.0, chela#536; the bridge
 * says so in `task_info.skills_on_claude_code`). An older or unknown chela keeps them hidden. One check for the Skills page, the framed
 * skill prompt and the chat's skill picker, so they cannot drift. Any other model: always offered, as before.
 */
export const skillsOffered = (info: { provider: string; skillsOnClaudeCode?: true } | null | undefined): boolean =>
  !onClaudeCodeModel(info) || info?.skillsOnClaudeCode === true;

/**
 * Page frame (v6 `.pagewrap` / `.page`): a column that scrolls on its own, a 900px page with the title and its one-line
 * intro, then the page's tabs. The app body never scrolls; this does.
 */
export function Page({ title, intro, heading, above, action, children }: {
  title: string; intro?: string; heading: Ref<HTMLHeadingElement>; children: ReactNode;
  /** Above the title: the way back to where this view came from. */
  above?: ReactNode;
  /** At the end of the title row: the view's one main action. */
  action?: ReactNode;
}) {
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto">
      <div className="mx-auto flex w-full max-w-[900px] flex-col gap-[22px] px-9 pb-16 pt-7">
        <div className="flex min-w-0 flex-col">
          {above}
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex min-w-0 flex-1 flex-col">
              <h1 ref={heading} tabIndex={-1} className="h1 outline-none [overflow-wrap:anywhere]">{title}</h1>
              {intro && <span className="text-13 text-muted [overflow-wrap:anywhere]">{intro}</span>}
            </div>
            {action}
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}
