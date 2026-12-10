import type { Provider } from "../protocol";

/** Terminal commands that sign in. Constants, never translated and never text from chela. They print a link and a device code (they open no browser). */
export const LOGIN_COMMAND: Partial<Record<Provider, string>> = { chatgpt: "chela login codex", grok: "chela login grok" };
