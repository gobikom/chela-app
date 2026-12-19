import { useRef, type KeyboardEvent, type ReactNode } from "react";

export type PageTab<Id extends string> = { id: Id; label: string };

/** DOM ids shared by a tab and its panel, so each names the other. */
export const tabId = (group: string, id: string) => `${group}-tab-${id}`;
export const panelId = (group: string, id: string) => `${group}-panel-${id}`;

/**
 * Page tabs (v6 `.ptabs`): a tablist with roving tabindex, arrows / Home / End that move and activate
 * (automatic activation: switching is instant and loses nothing), and a tabpanel named by its tab.
 */
export function PageTabs<Id extends string>({ group, label, tabs, active, onChange, focusPanel, children }: {
  group: string; label: string; tabs: readonly PageTab<Id>[]; active: Id; onChange: (id: Id) => void;
  /** Include the panel in the tab order when its first meaningful content is not focusable. */
  focusPanel?: boolean;
  children: ReactNode;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = tabs.length - 1;
    const next = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = tabs[next];
    if (!target) return;
    onChange(target.id);
    refs.current[next]?.focus();
  };
  return (
    <>
      <div role="tablist" aria-label={label} className="flex flex-wrap gap-1 border-b border-line">
        {tabs.map((tab, index) => {
          const on = tab.id === active;
          return (
            <button key={tab.id} ref={(el) => { refs.current[index] = el; }} type="button" role="tab"
              id={tabId(group, tab.id)} aria-controls={on ? panelId(group, tab.id) : undefined} aria-selected={on} tabIndex={on ? 0 : -1}
              onClick={() => onChange(tab.id)} onKeyDown={(event) => onKeyDown(event, index)}
              className={`page-tab -mb-px min-h-[38px] border-b-2 px-3.5 text-13.5 hover:text-fg ${on ? "border-accent font-semibold text-fg" : "border-transparent font-medium text-muted"}`}>
              <span className="page-tab-label block" data-label={tab.label}>{tab.label}</span>
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id={panelId(group, active)} aria-labelledby={tabId(group, active)} tabIndex={focusPanel ? 0 : undefined} className="flex flex-col gap-[22px]">
        {children}
      </div>
    </>
  );
}
