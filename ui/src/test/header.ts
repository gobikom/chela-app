/** The header's "+" (New task) button. The rail has a button of the same name, so tests ask for this one by its marker. */
export const plusButton = () => document.querySelector<HTMLButtonElement>('[data-task-action="new"]')!;

type User = { click: (el: Element) => Promise<void>; type: (el: Element, text: string) => Promise<void>; keyboard: (keys: string) => Promise<void> };

/**
 * The whole start flow as a person does it: "+" opens Home, the folder chip's popover takes a typed path (the
 * browser has no native picker), then the message is typed and sent.
 */
export async function startFromHome(
  user: User,
  { screen, within }: { screen: typeof import("@testing-library/react").screen; within: typeof import("@testing-library/react").within },
  folder = "~/project",
  message = "Tidy this folder",
) {
  await user.click(plusButton());
  if (folder !== "") {
    await user.click(screen.getByRole("button", { name: /^Folder for this task:/ }));
    const popover = screen.getByRole("dialog", { name: "Folder for this task" });
    await user.type(within(popover).getByRole("textbox", { name: "Or type a folder path" }), folder);
    await user.click(within(popover).getByRole("button", { name: "Use this folder" }));
    await user.keyboard("{Escape}");
  }
  await user.type(screen.getByRole("textbox", { name: "Message to chela" }), message);
  await user.click(screen.getByRole("button", { name: "Send" }));
}
