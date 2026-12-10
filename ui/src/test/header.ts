/** The header's "+" (New task) button. The rail has a button of the same name, so tests ask for this one by its marker. */
export const plusButton = () => document.querySelector<HTMLButtonElement>('[data-task-action="new"]')!;
