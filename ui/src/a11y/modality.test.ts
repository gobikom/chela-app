import { afterEach, beforeEach, expect, it } from "vitest";
import { installInputModality } from "./modality";

let dispose: () => void;
const input = () => document.documentElement.dataset.input;
beforeEach(() => { dispose = installInputModality(); });
afterEach(() => dispose());

it("starts as keyboard, so rings are available before anyone has touched the page", () => {
  expect(input()).toBe("keyboard");
});

it("a pointer (mouse, pen, touch) press switches to pointer and a key press switches back", () => {
  for (const type of ["pointerdown", "mousedown", "touchstart"]) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    expect(input()).toBe("keyboard");
    document.body.dispatchEvent(new Event(type, { bubbles: true }));
    expect(input()).toBe("pointer");
  }
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }));
  expect(input()).toBe("keyboard");
});

it("a modifier on its own (the start of a Cmd-click) does not count as keyboard", () => {
  document.dispatchEvent(new Event("pointerdown"));
  for (const key of ["Shift", "Control", "Alt", "Meta", "CapsLock"]) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key }));
    expect(input()).toBe("pointer");
  }
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
  expect(input()).toBe("keyboard");
});

it("the disposer stops tracking and clears the marker", () => {
  dispose();
  expect(input()).toBeUndefined();
  document.dispatchEvent(new Event("pointerdown"));
  expect(input()).toBeUndefined();
  dispose = installInputModality();
});
