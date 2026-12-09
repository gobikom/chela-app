import axe from "axe-core";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/**
 * Rules that currently fail on a known defect that is not attribute-level. TEMPORARY: each entry is
 * "<rule id> <css target>" and must be fixed (and removed) in PR 6b. The list must be empty by the end of 6b.
 */
export const knownIssues: string[] = [];

/** The page-level best-practice rules this app is audited against: reported (not failing) until PR 6b lands F11/F12 and turns them on. */
const BEST_PRACTICE = ["page-has-heading-one", "landmark-unique", "landmark-one-main", "region"];

type Found = { id: string; impact: string; targets: string[] };

export async function a11yViolations(container: Element): Promise<{ failing: Found[]; soft: Found[] }> {
  // color-contrast is off: jsdom has no layout or computed colour. Contrast is covered by the token math in
  // theme.test.ts, and by axe in a real browser in the Playwright smoke (PR 6c).
  const wcag = await axe.run(container, { runOnly: { type: "tag", values: TAGS }, rules: { "color-contrast": { enabled: false } } });
  const best = await axe.run(container, { runOnly: { type: "tag", values: ["best-practice"] } });
  const shape = (v: axe.Result): Found => ({ id: v.id, impact: v.impact ?? "unknown", targets: v.nodes.map((n) => n.target.join(" ")) });
  const failing = wcag.violations.map(shape)
    .map((f) => ({ ...f, targets: f.targets.filter((t) => !knownIssues.includes(`${f.id} ${t}`)) }))
    .filter((f) => f.targets.length > 0);
  return { failing, soft: best.violations.map(shape).filter((f) => BEST_PRACTICE.includes(f.id) || f.id.startsWith("aria-")) };
}

/** Fails with `id (impact): target` for every WCAG 2.0/2.1 A/AA violation under `container`. */
export async function expectNoA11yViolations(container: Element): Promise<void> {
  const { failing, soft } = await a11yViolations(container);
  if (soft.length > 0) console.info("axe best-practice (soft until 6b):", soft.map((f) => f.id).join(", "));
  if (failing.length > 0) {
    throw new Error(`axe found ${failing.length} violation(s):\n${failing.map((f) => `  ${f.id} (${f.impact}): ${f.targets.join(" | ")}`).join("\n")}`);
  }
}
