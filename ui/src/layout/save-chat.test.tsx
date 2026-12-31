import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { TaskId } from "../bridge/management";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import { TaskMenu } from "./TaskMenu";
import { SaveChatNotice } from "./save-chat";

const id = "0000000000000001" as TaskId;
beforeEach(() => i18n.changeLanguage("en"));
afterEach(() => vi.restoreAllMocks());

function open(withMessages: boolean | null, handler: (() => void) | false = () => {}) {
  const store = createTaskStore();
  if (withMessages) store.setState({ messages: [{ id: "u", role: "user", text: "hi" }] });
  const menu = <TaskMenu id={id} title="Task 1" state="done" onHide={() => {}} onSaveChat={handler || undefined} />;
  render(withMessages === null ? menu : <TaskOwner store={store}>{menu}</TaskOwner>);
  fireEvent.click(screen.getByRole("button", { name: "More actions for Task 1" }));
  return within(screen.getByRole("menu"));
}

it("the menu offers Save chat as file… when the task has messages, and runs it", () => {
  const save = vi.fn();
  const menu = open(true, save);
  fireEvent.click(menu.getByRole("menuitem", { name: "Save chat as file…" }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("menu")).toBeNull();
});

it("the menu has no save item for an empty task, with no store, or with no handler", () => {
  expect(open(false).queryByRole("menuitem", { name: "Save chat as file…" })).toBeNull();
});
it("no save item without a task store (Home rows)", () => {
  expect(open(null).queryByRole("menuitem", { name: "Save chat as file…" })).toBeNull();
});
it("no save item without a handler", () => {
  expect(open(true, false).queryByRole("menuitem", { name: "Save chat as file…" })).toBeNull();
});

it("announces only the fixed result text in a polite status", () => {
  const { rerender } = render(<SaveChatNotice notice={null} />);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  rerender(<SaveChatNotice notice={{ kind: "saved", n: 1 }} />);
  expect(screen.getByRole("status")).toHaveTextContent("Chat saved.");
  act(() => rerender(<SaveChatNotice notice={{ kind: "failed", n: 2 }} />));
  expect(screen.getByRole("status")).toHaveTextContent("Couldn't save the chat.");
});

it.each([[false, "Set a goal…"], [true, "Change the goal…"]] as const)(
  "offers %s goal in the menu and passes the menu button as opener",
  (goalSet, name) => {
    const store = createTaskStore();
    const onGoal = vi.fn();
    render(<TaskOwner store={store}><TaskMenu id={id} title="Task 1" state="done" onHide={() => {}} onGoal={onGoal} goalSet={goalSet} /></TaskOwner>);
    const more = screen.getByRole("button", { name: "More actions for Task 1" });
    fireEvent.click(more);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name }));
    expect(onGoal).toHaveBeenCalledWith(more);
    expect(screen.queryByRole("menu")).toBeNull();
  },
);

it("has no goal item without onGoal", () => {
  const menu = open(true);
  expect(menu.queryByRole("menuitem", { name: /goal/i })).toBeNull();
});
