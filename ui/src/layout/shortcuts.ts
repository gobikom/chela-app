export type Shortcut = {
  id: "palette" | "help" | "new_task" | "settings" | "find" | "send" | "newline" | "allow" | "deny" | "move";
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
  find: { id: "find", group: "task", labelKey: "shortcuts.find", apple: ["⌘F"], other: ["Ctrl F"], aria: "Meta+F Control+F", code: "KeyF", key: "f", global: true },
  send: { id: "send", group: "task", labelKey: "shortcuts.send", apple: ["⏎"], other: ["⏎"], aria: "Enter", global: false },
  newline: { id: "newline", group: "task", labelKey: "shortcuts.newline", apple: ["⇧⏎"], other: ["Shift ⏎"], aria: "Shift+Enter", global: false },
  allow: { id: "allow", group: "approval", labelKey: "shortcuts.allow", apple: ["⌘⏎"], other: ["Ctrl ⏎"], aria: "Meta+Enter Control+Enter", global: false },
  deny: { id: "deny", group: "approval", labelKey: "shortcuts.deny", apple: ["Esc"], other: ["Esc"], aria: "Escape", global: false },
  move: { id: "move", group: "lists", labelKey: "shortcuts.move", apple: ["← → ↑ ↓"], other: ["← → ↑ ↓"], aria: "ArrowLeft ArrowRight ArrowUp ArrowDown", global: false },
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

export function matchKey(event: KeyboardEvent, entry: Shortcut): boolean {
  return event.key.toLowerCase() === entry.key || event.code === entry.code;
}

export function glyphs(entry: Shortcut): string[] {
  return isApple() ? entry.apple : entry.other;
}

/** The bridge's approval channel is available on Linux only (bridge/src/wire/start.rs). */
export function approvalShortcutsAvailable(): boolean {
  return /^Linux\b/i.test(navigator.platform) && !/Android/i.test(navigator.userAgent);
}
