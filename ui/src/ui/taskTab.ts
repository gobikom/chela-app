/**
 * Task tab (header): selected = bold label + 2px accent underline sitting on the header's bottom border; never a filled pill.
 * The bold width is reserved by `.page-tab-label` (index.css) so choosing a tab never shifts its neighbours.
 */
export const TASK_TAB_LIST = "-mb-px self-stretch";
export const taskTabClass = (on: boolean) =>
  "flex min-h-[34px] max-w-[230px] shrink-0 items-center gap-2 whitespace-nowrap rounded-t-md px-3 text-13 motion-safe:transition-colors " +
  (on ? "font-semibold text-fg shadow-[inset_0_-2px_0_hsl(var(--accent))]" : "font-medium text-muted hover:bg-ctl hover:text-fg");
