export type Shortcut = {
  id: "palette" | "help" | "new_task" | "settings" | "sidebar" | "find" | "find_next" | "find_previous" | "send" | "newline" | "allow" | "deny" | "move" | "first_item" | "last_item";
  group: "general" | "task" | "approval" | "lists";
  labelKey: string;
  apple: string[];
  other: string[];
  aria: string;
  code?: string;
  key?: string;
  global: boolean;
};

export const shortcut = {
  palette: { id: "palette", group: "general", labelKey: "shortcuts.palette", apple: ["⌘K"], other: ["Ctrl K"], aria: "Control+K Meta+K", code: "KeyK", key: "k", global: true },
  help: { id: "help", group: "general", labelKey: "shortcuts.help", apple: ["⌘/", "?"], other: ["Ctrl /", "?"], aria: "Meta+/ Control+/ Shift+/", code: "Slash", key: "/", global: true },
  new_task: { id: "new_task", group: "general", labelKey: "rail.new_task", apple: ["⌘N"], other: ["Ctrl N"], aria: "Meta+N Control+N", code: "KeyN", key: "n", global: true },
  settings: { id: "settings", group: "general", labelKey: "settings.title", apple: ["⌘,"], other: ["Ctrl ,"], aria: "Meta+, Control+,", code: "Comma", key: ",", global: true },
  sidebar: { id: "sidebar", group: "general", labelKey: "shortcuts.sidebar", apple: ["⌘B"], other: ["Ctrl B"], aria: "Meta+B Control+B", code: "KeyB", key: "b", global: true },
  find: { id: "find", group: "task", labelKey: "shortcuts.find", apple: ["⌘F"], other: ["Ctrl F"], aria: "Meta+F Control+F", code: "KeyF", key: "f", global: true },
  find_next: { id: "find_next", group: "task", labelKey: "shortcuts.find_next", apple: ["⏎"], other: ["⏎"], aria: "Enter", key: "enter", global: false },
  find_previous: { id: "find_previous", group: "task", labelKey: "shortcuts.find_previous", apple: ["⇧⏎"], other: ["Shift ⏎"], aria: "Shift+Enter", key: "enter", global: false },
  send: { id: "send", group: "task", labelKey: "shortcuts.send", apple: ["⏎"], other: ["⏎"], aria: "Enter", global: false },
  newline: { id: "newline", group: "task", labelKey: "shortcuts.newline", apple: ["⇧⏎"], other: ["Shift ⏎"], aria: "Shift+Enter", global: false },
  allow: { id: "allow", group: "approval", labelKey: "shortcuts.allow", apple: ["⌘⏎"], other: ["Ctrl ⏎"], aria: "Meta+Enter Control+Enter", global: false },
  deny: { id: "deny", group: "approval", labelKey: "shortcuts.deny", apple: ["Esc"], other: ["Esc"], aria: "Escape", global: false },
  move: { id: "move", group: "lists", labelKey: "shortcuts.move", apple: ["← → ↑ ↓"], other: ["← → ↑ ↓"], aria: "ArrowLeft ArrowRight ArrowUp ArrowDown", global: false },
  first_item: { id: "first_item", group: "lists", labelKey: "shortcuts.first_item", apple: ["Home"], other: ["Home"], aria: "Home", key: "home", global: false },
  last_item: { id: "last_item", group: "lists", labelKey: "shortcuts.last_item", apple: ["End"], other: ["End"], aria: "End", key: "end", global: false },
} satisfies Partial<Record<Shortcut["id"], Shortcut>>;

export const SHORTCUTS: readonly Shortcut[] = Object.values(shortcut);

export function isApple(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
}

export function isTypingIme(event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

export function primaryMod(event: KeyboardEvent): boolean {
  return event.metaKey || (event.ctrlKey && !isApple());
}

export function matchKey(event: Pick<KeyboardEvent, "key" | "code">, entry: Shortcut): boolean {
  return event.key.toLowerCase() === entry.key || (entry.code !== undefined && event.code === entry.code);
}

const globalChords = [shortcut.palette, shortcut.help, shortcut.new_task, shortcut.settings, shortcut.sidebar, shortcut.find];

/** Resolve each chord to a single command, even if logical key and physical code disagree. */
export function resolveGlobalChord(event: KeyboardEvent) {
  if (event.defaultPrevented || isTypingIme(event) || event.altKey || event.key === "Escape") return;
  const primary = primaryMod(event);
  // Preserve Search's existing Ctrl+K binding on Apple; other chords use the primary modifier.
  const eligible = globalChords.filter((entry) => (primary || (entry === shortcut.palette && event.ctrlKey))
    && (!event.shiftKey || entry === shortcut.help));
  const key = event.key.toLowerCase();
  return eligible.find((entry) => entry.key === key) ?? eligible.find((entry) => entry.code === event.code);
}

export function glyphs(entry: Shortcut): string[] {
  return isApple() ? entry.apple : entry.other;
}

/** The bridge's approval channel is available on Linux only (bridge/src/wire/start.rs). */
export function approvalShortcutsAvailable(): boolean {
  return /^Linux\b/i.test(navigator.platform) && !/Android/i.test(navigator.userAgent);
}
