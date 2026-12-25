import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import type { AgentSource } from "../protocol";
import { Badge } from "../ui/Badge";
import { Card } from "../ui/Card";
import { Disclosure } from "../ui/Disclosure";
import { RowButton } from "../ui/RowButton";
import { AgentDetails } from "./AgentDetails";
import { NOTE, SECTION } from "./screen";

/** The groups, in the order shown: chela's own `source` values, nothing guessed. */
export const AGENT_GROUPS: readonly AgentSource[] = ["project", "user", "built_in"];

/**
 * Agents of the visible task: the helpers chela can hand work to, grouped by where chela found them, and a read-only details view
 * per agent. The names and descriptions are chela's own listing (third-party text): shown here only, kept in the open task's memory
 * and never logged. Nothing here starts an agent; chela decides when to use one.
 */
export function Agents() {
  const { t } = useTranslation();
  const { info } = useVisibleTask();
  const list = info?.agentList ?? null;
  // "Built-in" starts collapsed; the rest open.
  const [closed, setClosed] = useState<ReadonlySet<AgentSource>>(new Set<AgentSource>(["built_in"]));
  const [shown, setShown] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const idBase = useId();
  // The row to give focus back to when the details close (Back or Esc).
  const returnTo = useRef<string | null>(null);
  const agent = shown === null ? null : list?.items.find((item) => item.name === shown) ?? null;
  // The listed agent went away (the list changed): drop the selection, so it cannot come back if the name is listed again.
  useEffect(() => { if (shown !== null && agent === null) setShown(null); }, [shown, agent]);
  useEffect(() => {
    if (agent !== null || returnTo.current === null) return;
    const name = returnTo.current;
    returnTo.current = null;
    const rows = [...(root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
    (rows.find((el) => el.dataset.row === name) ?? rows[0] ?? root.current?.querySelector<HTMLElement>("button"))?.focus();
  }, [agent]);
  if (agent) return <div ref={root}><AgentDetails agent={agent} onBack={() => setShown(null)} /></div>;
  const groups = AGENT_GROUPS.map((source) => ({ source, items: list?.items.filter((item) => item.source === source) ?? [] })).filter((g) => g.items.length > 0);
  // A lone group is always open, even Built-in (a task with only built-in agents would otherwise show a closed header and nothing else).
  const isOpen = (source: AgentSource) => groups.length === 1 || !closed.has(source);
  return (
    <div ref={root}>
      <p className="text-13 text-muted">{t("agents.intro")}</p>
      <h2 className={SECTION}>{t("agents.list_title")}</h2>
      {list ? (
        <>
          {groups.map(({ source, items }) => (
            <Disclosure key={source} className="mb-3" label={t(`agents.group_${source}`)} count={items.length} open={isOpen(source)}
              onToggle={() => setClosed((now) => { const next = new Set(now); if (!next.delete(source)) next.add(source); return next; })}>
              <Card as="ul" variant="list" size="sm">
                {items.map((item) => (
                  <li key={item.name}>
                    <RowButton data-row={item.name} className="items-center" aria-describedby={item.description ? `${idBase}-${item.name}` : undefined} onClick={() => { returnTo.current = item.name; setShown(item.name); }}>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <bdi dir="ltr" className="min-w-0 break-all font-mono text-xs text-fg">{item.name}</bdi>
                        {item.description && <span id={`${idBase}-${item.name}`} dir="auto" className="truncate text-xs text-muted">{item.description}</span>}
                      </span>
                      <Badge className="shrink-0">{t(`agents.source_${source}`)}</Badge>
                    </RowButton>
                  </li>
                ))}
              </Card>
            </Disclosure>
          ))}
          {list.hidden > 0 && <p className={NOTE}>{t("agents.hidden", { count: list.hidden })}</p>}
        </>
      ) : (
        <p className="text-sm">{t(info?.provider === "claude_code" ? "agents.agent_model" : "agents.unavailable")}</p>
      )}
    </div>
  );
}
