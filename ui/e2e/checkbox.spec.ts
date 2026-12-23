import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

// The Checkbox primitive in a real browser (the dev gallery on :4174): axe incl. colour-contrast, 3:1 for the edge, the tick and the focus edge, in
// light and dark, with English and Thai labels, and aria-disabled blocking activation. State is waited on, never time.
const GALLERY = "http://127.0.0.1:4174/gallery.html";
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

const lum = (rgb: number[]) => {
  const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const ratio = (a: number[], b: number[]) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };

async function open(page: Page, theme: "light" | "dark") {
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(`${GALLERY}#th=${theme}`);
  const section = page.locator('[data-primitive="Checkbox"]');
  await expect(section).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  return section;
}

/** Computed edge / fill / tick colours of one checkbox and the opaque surface behind it, as rgb arrays. */
function paint(box: Locator) {
  return box.evaluate((el) => {
    const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    let surface = [12, 12, 12];
    for (let node = el.parentElement; node; node = node.parentElement) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c.length === 3 || (c.length === 4 && c[3]! > 0.99)) { surface = c.slice(0, 3); break; }
    }
    const style = getComputedStyle(el);
    const tick = el.nextElementSibling ? getComputedStyle(el.nextElementSibling) : null;
    return { edge: parse(style.borderTopColor).slice(0, 3), fill: parse(style.backgroundColor).slice(0, 3), surface, tick: tick ? parse(tick.color).slice(0, 3) : [], width: style.borderTopWidth, shadow: style.boxShadow };
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`Checkbox gallery (${theme}, EN + TH): axe, 3:1 edge, tick and focus edge`, async ({ page }) => {
    const section = await open(page, theme);
    const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).disableRules(["scrollable-region-focusable"]) // the gallery's own scroller, not the primitive
      .analyze();
    expect([...passes, ...incomplete, ...violations].map((r) => r.id), "axe ran color-contrast").toContain("color-contrast");
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);

    await expect(section.getByRole("checkbox", { name: "แสดงงานที่ซ่อนไว้ (2)" })).toBeVisible();
    for (const name of ["Off", "On", "Claude Code, 42 chats", "แสดงงานที่ซ่อนไว้ (2)"]) {
      const box = section.getByRole("checkbox", { name, exact: true });
      const p = await paint(box);
      expect(parseFloat(p.width), `${name} has a border`).toBeGreaterThan(0);
      const checked = await box.isChecked();
      // Unchecked: the control border against the surface. Checked: the fill against the surface, and the tick against the fill.
      expect(ratio(checked ? p.fill : p.edge, p.surface), `${name} edge/fill vs surface`).toBeGreaterThanOrEqual(3);
      if (checked) expect(ratio(p.tick, p.fill), `${name} tick vs fill`).toBeGreaterThanOrEqual(3);
    }
    // The tick is drawn only when checked.
    await expect(section.getByRole("checkbox", { name: "On", exact: true }).locator("xpath=following-sibling::span")).toBeVisible();
    await expect(section.getByRole("checkbox", { name: "Off", exact: true }).locator("xpath=following-sibling::span")).toBeHidden();

    // Keyboard focus: the border turns to the ring colour (3:1 on the surface) with a 1px edge, and Space toggles.
    const off = section.getByRole("checkbox", { name: "Off", exact: true });
    await off.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(off).toBeFocused();
    const rest = await paint(off);
    expect(rest.shadow).not.toBe("none");
    expect(ratio(rest.edge, rest.surface), "focus border vs surface").toBeGreaterThanOrEqual(3);
    await page.keyboard.press("Space");
    await expect(off).toBeChecked();
  });
}

test("Checkbox gallery: disabled and aria-disabled boxes do not change by click, label click or Space", async ({ page }) => {
  const section = await open(page, "light");
  const missing = section.getByRole("checkbox", { name: "Codex" });
  await expect(missing).toHaveAttribute("aria-disabled", "true");
  await missing.click({ force: true });
  await section.getByText("Codex", { exact: true }).click({ force: true });
  await missing.focus();
  await expect(missing).toBeFocused();
  await page.keyboard.press("Space");
  await expect(missing).not.toBeChecked();
  const on = section.getByRole("checkbox", { name: "Not available on", exact: true });
  await on.click({ force: true });
  await expect(on).toBeChecked();
  const disabled = section.getByRole("checkbox", { name: "Already imported" });
  await expect(disabled).toBeDisabled();
  await section.getByText("Already imported").click({ force: true });
  await expect(disabled).toBeChecked();
});

test("Checkbox gallery: forced colors keep the box edge and the checked fill distinguishable", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  const section = await open(page, "dark");
  const off = await paint(section.getByRole("checkbox", { name: "Off", exact: true }));
  const on = await paint(section.getByRole("checkbox", { name: "On", exact: true }));
  expect(off.fill).not.toEqual(on.fill);
  expect(on.tick).not.toEqual(on.fill);
});
