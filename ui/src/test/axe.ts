import axe from "axe-core";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/**
 * Rules that currently fail on a known defect that is not attribute-level. TEMPORARY: each entry is
 * "<rule id> <css target>" and must be fixed and removed. Empty since PR 6b.
 */
export const knownIssues: string[] = [];

/** The best-practice rules this app is audited against (plus every `aria-*` rule). They fail the check, like the WCAG rules. */
const BEST_PRACTICE = ["page-has-heading-one", "heading-order", "landmark-unique", "landmark-one-main", "region"];

type Found = { id: string; impact: string; targets: string[] };

export async function a11yViolations(container: Element): Promise<{ failing: Found[]; soft: Found[] }> {
  // color-contrast is off: jsdom has no layout or computed colour. Contrast is covered by the token math in
  // theme.test.ts, and by axe in a real browser in the Playwright smoke (PR 6c).
  const wcag = await axe.run(container, { runOnly: { type: "tag", values: TAGS }, rules: { "color-contrast": { enabled: false } } });
  const best = await axe.run(container, { runOnly: { type: "tag", values: ["best-practice"] } });
  const shape = (v: axe.Result): Found => ({ id: v.id, impact: v.impact ?? "unknown", targets: v.nodes.map((n) => n.target.join(" ")) });
  const bestShaped = best.violations.map(shape);
  const audited = (f: Found) => BEST_PRACTICE.includes(f.id) || f.id.startsWith("aria-");
  const failing = [...wcag.violations.map(shape), ...bestShaped.filter(audited)]
    .map((f) => ({ ...f, targets: f.targets.filter((t) => !knownIssues.includes(`${f.id} ${t}`)) }))
    .filter((f) => f.targets.length > 0);
  // Soft: any other best-practice rule that fires. Reported, not failing; a11y.test.tsx pins its exact set.
  return { failing, soft: bestShaped.filter((f) => !audited(f)) };
}

/** Fails with `id (impact): target` for every WCAG 2.0/2.1 A/AA violation under `container`. */
export async function expectNoA11yViolations(container: Element): Promise<void> {
  const { failing, soft } = await a11yViolations(container);
  if (soft.length > 0) console.info("axe best-practice (soft):", soft.map((f) => f.id).join(", "));
  if (failing.length > 0) {
    throw new Error(`axe found ${failing.length} violation(s):\n${failing.map((f) => `  ${f.id} (${f.impact}): ${f.targets.join(" | ")}`).join("\n")}`);
  }
}
