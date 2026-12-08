import { expect, it } from "vitest";
import { isManagedWorkspace } from "./workspace-route";

it.each([
  ["/?tasks=1", true],
  ["/?tasks=1&doc=2", true],
  ["/", false],
  ["/?doc=2", false],
  ["/index.html?tasks=1", false],
  ["/?tasks=1&doc=3", false],
  ["/?doc=2&tasks=1", false],
  ["/?tasks=1&tasks=1", false],
] as const)("routes %s to the correct workspace", (route, managed) => {
  expect(isManagedWorkspace(new URL(route, "http://127.0.0.1"))).toBe(managed);
});
