import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { expectNoA11yViolations } from "./axe";

it("fails a button with no accessible name and passes a named one", async () => {
  const bad = render(<main><button type="button" /></main>);
  await expect(expectNoA11yViolations(bad.container)).rejects.toThrow(/button-name/);
  bad.unmount();
  const good = render(<main><button type="button">Send</button></main>);
  await expect(expectNoA11yViolations(good.container)).resolves.toBeUndefined();
});
