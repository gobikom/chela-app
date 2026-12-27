/**
 * Task tab (header): selected = bold label + 2px ring bottom border, flush with the header's bottom border (the header slot and tablist stretch to it); never a filled pill; hover changes the text colour only.
 * The bold width is reserved by `.page-tab-label` (index.css) so choosing a tab never shifts its neighbours.
 */
export const TASK_TAB_LIST = "-mb-px self-stretch items-stretch";
export const taskTabClass = (on: boolean, chip = false) =>
  `${chip ? "max-w-[330px]" : "max-w-[230px]"} ` +
  "task-tab flex min-h-[34px] shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-3 text-13 motion-safe:transition-colors " +
  (on ? "border-ring font-semibold text-fg" : "border-transparent font-medium text-muted hover:text-fg");
