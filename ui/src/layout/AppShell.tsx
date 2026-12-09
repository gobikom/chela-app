import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AiServices } from "./AiServices";
import { Connectors } from "./Connectors";
import { Instructions } from "./Instructions";
import { ModelChoiceProvider } from "./model-choice";
import { Settings } from "./Settings";
import { Skills } from "./Skills";
import { SafetyProvider } from "./safety";

/** The 52px top strip inside `main`; `ps-10` keeps its content clear of the brand that overhangs the 64px header cell. */
export const STRIP = "relative flex min-h-[52px] shrink-0 flex-wrap items-center gap-2 border-b border-line ps-10 pe-3";

// 18px stroke icons, one path each (house, sparkle, document, chip, plug, files, sliders).
const SECTIONS = [
  ["tasks", "M3 9.5 10 3.5l7 6V17H3z"],
  ["skills", "M10 2.5v4M10 13.5v4M2.5 10h4M13.5 10h4M10 6.5l1.5 2 2 1.5-2 1.5-1.5 2-1.5-2-2-1.5 2-1.5z"],
  ["instructions", "M5 2.5h10v15H5zM8 6.5h4M8 10h4M8 13.5h2"],
  ["ai_services", "M6 6h8v8H6zM8 2.5V6M12 2.5V6M8 14v3.5M12 14v3.5M2.5 8H6M2.5 12H6M14 8h3.5M14 12h3.5"],
  ["connectors", "M7 2.5V6M13 2.5V6M5 6h10v3a5 5 0 0 1-10 0zM10 14v3.5"],
  ["changed_files", "M7 5.5h9v12H7zM4 14.5v-12h9"],
  ["settings", "M3 5.5h14M3 10h14M3 14.5h14M7 4v3M13 8.5v3M9 13v3"],
] as const;

export type Section = "tasks" | "skills" | "instructions" | "ai_services" | "connectors" | "settings";
// Default (no AppShell, e.g. a bare ManagedDeck in tests): always on Tasks.
// `focusHeading`: the section was opened by an in-page button (not the rail), so it should move focus to its h1.
// The rail keeps focus on its own button, so arrowing through it is never interrupted.
type ShowOptions = { focusHeading?: boolean };
const SectionContext = createContext<{ section: Section; focusHeading: boolean; show: (section: Section, options?: ShowOptions) => void }>({
  section: "tasks", focusHeading: false, show: () => {},
});
export const useSection = () => useContext(SectionContext);

/** Ref for a section's h1: focuses it on mount when the section was opened by an in-page button. */
export function useHeadingFocus() {
  const { focusHeading } = useSection();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeading) heading.current?.focus();
    // Mount only: a later re-render must not pull focus back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return heading;
}

/** Task content below the strip. Stays mounted (sockets, drafts) but hidden while another screen takes its place. */
export function TaskView({ className, panel, children }: {
  className?: string;
  /** Makes the task content the tabpanel of a tab (the CLI page); the managed deck draws its own panels. */
  panel?: { id: string; labelledBy: string };
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { section } = useSection();
  const away = section !== "tasks";
  return (
    <>
      {/* No display utility while hidden: Tailwind's preflight `[hidden]` rule would lose to it. */}
      <div hidden={away} className={away ? undefined : className}
        {...(panel && { id: panel.id, role: "tabpanel", "aria-labelledby": panel.labelledBy })}>
        <h1 className="sr-only">{t("rail.tasks")}</h1>
        {children}
      </div>
      {section === "settings" && <Settings />}
      {section === "skills" && <Skills />}
      {section === "instructions" && <Instructions />}
      {section === "ai_services" && <AiServices />}
      {section === "connectors" && <Connectors />}
    </>
  );
}

function Rail({ section, show }: { section: Section; show: (section: Section, options?: ShowOptions) => void }) {
  const { t } = useTranslation();
  const [focus, setFocus] = useState(0);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = SECTIONS.length - 1;
    const next = { ArrowDown: focus === last ? 0 : focus + 1, ArrowUp: focus === 0 ? last : focus - 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setFocus(next);
    refs.current[next]?.focus();
  };
  return (
    <nav aria-label={t("rail.label")} className="col-start-1 row-start-2 border-e border-line py-2">
      <div role="toolbar" aria-orientation="vertical" onKeyDown={onKeyDown}
        className="flex flex-col items-center gap-1">
        {SECTIONS.map(([key, path], i) => {
          const label = t(`rail.${key}`);
          const enabled = key !== "changed_files";
          const current = key === section;
          return (
            <button
              key={key}
              ref={(el) => { refs.current[i] = el; }}
              type="button"
              tabIndex={i === focus ? 0 : -1}
              onFocus={() => setFocus(i)}
              onClick={enabled ? () => show(key) : undefined}
              aria-current={current ? "page" : undefined}
              aria-disabled={enabled ? undefined : "true"}
              aria-describedby={enabled ? undefined : "rail-soon"}
              title={enabled ? label : `${label} — ${t("tabs.soon")}`}
              className={`grid h-10 w-10 place-items-center rounded-md motion-safe:transition-colors hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${current ? "bg-accent/10 text-accent" : enabled ? "text-muted" : "text-muted opacity-60"}`}
            >
              <svg aria-hidden="true" focusable="false" width="18" height="18" viewBox="0 0 20 20" fill="none"
                stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d={path} />
              </svg>
              <span className="sr-only">{label}</span>
            </button>
          );
        })}
      </div>
      <span id="rail-soon" hidden>{t("tabs.soon")}</span>
    </nav>
  );
}

/** App frame: brand banner, section rail, and `main` (a STRIP supplied by the caller, then a TaskView). Navigation is in-memory only: a reload starts on Tasks. */
export function AppShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [shown, setShown] = useState<{ section: Section; focusHeading: boolean }>({ section: "tasks", focusHeading: false });
  const { section, focusHeading } = shown;
  const show = (next: Section, options?: ShowOptions) => setShown({ section: next, focusHeading: options?.focusHeading === true });
  return (
    <SectionContext.Provider value={{ section, focusHeading, show }}>
    <SafetyProvider>
    <ModelChoiceProvider>
    <div className="grid h-screen grid-cols-[64px_minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)]">
      <header className="relative z-10 col-start-1 row-start-1 flex items-center gap-2 whitespace-nowrap border-b border-line ps-3.5">
        <span aria-hidden="true" className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-accent font-mono text-sm text-accent-fg">❯</span>
        <span className="text-sm font-semibold">{t("app.title")}</span>
      </header>
      <Rail section={section} show={show} />
      <main className="col-start-2 row-span-2 row-start-1 flex min-h-0 flex-col">{children}</main>
    </div>
    </ModelChoiceProvider>
    </SafetyProvider>
    </SectionContext.Provider>
  );
}
