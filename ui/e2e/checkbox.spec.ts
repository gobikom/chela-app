import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

// The Checkbox primitive in a real browser (the dev gallery on :4174): axe incl. colour-contrast, 3:1 for the edge, the tick and the focus edge, in
// light and dark, with English and Thai labels, and aria-disabled blocking activation. State is waited on, never time.
const GALLERY = "http://127.0.0.1:4174/gallery.html";
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

const lum = (rgb: number[]) => {
  const [r, g, b] = rgb.slice(0, 3).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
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

/** Composite an rgba colour (alpha last, optional) over an opaque rgb surface. */
const over = (fg: number[], bg: number[]) => { const a = fg[3] ?? 1; return fg.slice(0, 3).map((v, i) => v * a + bg[i]! * (1 - a)); };

/** What the browser resolves a colour (token swatch or system keyword) to, as numbers. */
const resolved = (page: Page, css: string) =>
  page.evaluate((value) => {
    const probe = document.createElement("div");
    probe.style.color = value;
    document.body.appendChild(probe);
    const out = (getComputedStyle(probe).color.match(/[\d.]+/g) ?? []).map(Number);
    probe.remove();
    return out;
  }, css);

/** The visible outside focus shadow as the browser computes it (Tailwind stacks transparent ring layers first): its colour numbers and four lengths. */
const shadowOf = (box: Locator) =>
  box.evaluate((el) => {
    const value = getComputedStyle(el).boxShadow;
    const layers = [...value.matchAll(/(rgba?\([^)]*\))\s+(-?[\d.]+px)\s+(-?[\d.]+px)\s+(-?[\d.]+px)\s+(-?[\d.]+px)/g)]
      .map((m) => ({ colour: m[1]!.match(/[\d.]+/g)!.map(Number), lengths: m.slice(2) }))
      .filter((layer) => (layer.colour[3] ?? 1) > 0);
    return { value, layers, colour: layers.at(-1)?.colour ?? [], lengths: layers.at(-1)?.lengths ?? [], count: layers.length };
  });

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
    return { opacity: style.opacity, edge: parse(style.borderTopColor), fill: parse(style.backgroundColor), surface, tick: tick ? parse(tick.color).slice(0, 3) : [], width: style.borderTopWidth, shadow: style.boxShadow, outlineStyle: style.outlineStyle, outlineOffset: style.outlineOffset, outlineColor: parse(style.outlineColor) };
  });
}

const SECTION = '[data-primitive="Checkbox"]';

for (const theme of ["light", "dark"] as const) {
  test(`Checkbox gallery (${theme}, EN + TH): axe, 3:1 edge, tick and focus edge`, async ({ page }) => {
    const section = await open(page, theme);
    // Scoped to the Checkbox section (the gallery's own scroller is outside it). axe measures colour only for what is on screen, so scroll it into view.
    await section.scrollIntoViewIfNeeded();
    const { violations, passes, incomplete } = await new AxeBuilder({ page }).include(SECTION).withTags(TAGS).analyze();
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

    // Keyboard focus, unchecked and checked: the border is the ring colour (3:1 on the surface) and a 1px, 0-blur, full-strength ring edge sits outside it.
    const ring = await resolved(page, await page.locator('[data-primitive="tokens"] .bg-ring').first().evaluate((el) => getComputedStyle(el).backgroundColor));
    for (const name of ["Off", "On"]) {
      const box = section.getByRole("checkbox", { name, exact: true });
      await box.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(box).toBeFocused();
      const p = await paint(box);
      const edge = await shadowOf(box);
      expect(edge.colour.slice(0, 3), `${name} focus edge is the ring colour`).toEqual(ring.slice(0, 3));
      expect(edge.colour[3] ?? 1, `${name} focus edge is opaque`).toBe(1);
      expect(edge.lengths, `${name} focus edge: no offset, no blur, 1px spread (${edge.value})`).toEqual(["0px", "0px", "0px", "1px"]);
      expect(edge.count, `${name} has exactly one visible shadow layer (${edge.value})`).toBe(1);
      expect(p.opacity).toBe("1");
      expect(ratio(over(edge.colour, p.surface), p.surface), `${name} focus edge vs surface`).toBeGreaterThanOrEqual(3);
      expect(ratio(p.edge, p.surface), `${name} focus border vs surface`).toBeGreaterThanOrEqual(3);
    }
    await section.getByRole("checkbox", { name: "Off", exact: true }).focus();
    await page.keyboard.press("Space");
    await expect(section.getByRole("checkbox", { name: "Off", exact: true })).toBeChecked();

    // An aria-disabled box keeps its focus edge at full strength: no opacity on the input, so the composited edge stays at 3:1 on the surface.
    for (const name of ["Not available off", "Not available on", "Codex"]) {
      const box = section.getByRole("checkbox", { name, exact: true });
      await box.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(box).toBeFocused();
      const p = await paint(box);
      const edge = await shadowOf(box);
      expect(p.opacity, `${name} has no opacity`).toBe("1");
      expect(edge.colour.slice(0, 3), `${name} focus edge is the ring colour`).toEqual(ring.slice(0, 3));
      expect(edge.colour[3] ?? 1, `${name} focus edge is opaque`).toBe(1);
      expect(edge.lengths).toEqual(["0px", "0px", "0px", "1px"]);
      expect(ratio(over(edge.colour, p.surface), p.surface), `${name} composited focus edge vs surface`).toBeGreaterThanOrEqual(3);
      expect(ratio(over(p.edge, p.surface), p.surface), `${name} focus border vs surface`).toBeGreaterThanOrEqual(3);
    }
  });
}

test("Checkbox gallery: disabled and aria-disabled boxes do not change by click, label click or Space, and a bubbling ancestor never sees a flipped value", async ({ page }) => {
  const section = await open(page, "light");
  // Ancestor listeners (click bubbling, input) on the section, recording the checked value any click on a box shows and every input event.
  await section.evaluate((el) => {
    const w = window as unknown as { __seen: string[]; __inputs: number };
    w.__seen = []; w.__inputs = 0;
    // On every click that bubbles to the section, record each aria-disabled box's value (a pointer click targets the label, not the box).
    el.addEventListener("click", () => {
      for (const box of el.querySelectorAll<HTMLInputElement>("input[aria-disabled=true]")) w.__seen.push(`${box.getAttribute("aria-label") ?? "Codex"}:${box.checked}`);
    });
    el.addEventListener("input", () => { w.__inputs += 1; });
    el.addEventListener("change", () => { w.__inputs += 1; });
  });
  const state = () => page.evaluate(() => { const w = window as unknown as { __seen: string[]; __inputs: number }; return { seen: [...w.__seen], inputs: w.__inputs }; });
  const missing = section.getByRole("checkbox", { name: "Codex" });
  await expect(missing).toHaveAttribute("aria-disabled", "true");
  const on = section.getByRole("checkbox", { name: "Not available on", exact: true });
  const off = section.getByRole("checkbox", { name: "Not available off", exact: true });
  for (const [box, expected] of [[missing, false], [on, true], [off, false]] as const) {
    await box.click({ force: true });
    await box.focus();
    await expect(box).toBeFocused();
    await page.keyboard.press("Space");
    await expect(box).toBeChecked({ checked: expected });
  }
  await section.getByText("Codex", { exact: true }).click({ force: true });
  await expect(missing).not.toBeChecked();
  await section.getByText("Not found on this Mac.").click({ force: true });
  await expect(missing).not.toBeChecked();
  const after = await state();
  expect(after.inputs, "no input or change event").toBe(0);
  // Every click that reached the section saw the box unchanged: only "Not available on" is checked.
  expect(after.seen.length, "the clicks did reach the section").toBeGreaterThan(0);
  expect(after.seen.filter((v) => v !== "Not available on:true" && v !== "Not available off:false" && v !== "Codex:false" && !v.startsWith("Parent flips:")), "a flipped value was seen").toEqual([]);
  const disabled = section.getByRole("checkbox", { name: "Already imported" });
  await expect(disabled).toBeDisabled();
  await section.getByText("Already imported").click({ force: true });
  await expect(disabled).toBeChecked();
});

test("Checkbox gallery: forced colors keep the unchecked edge, the checked fill and the zero-offset focus outline", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  const section = await open(page, "dark");
  const buttonText = await resolved(page, "ButtonText");
  const highlight = await resolved(page, "Highlight");
  const offBox = section.getByRole("checkbox", { name: "Off", exact: true });
  const onBox = section.getByRole("checkbox", { name: "On", exact: true });
  const off = await paint(offBox);
  const on = await paint(onBox);
  expect(off.edge.slice(0, 3), "unchecked edge is ButtonText").toEqual(buttonText.slice(0, 3));
  expect(on.fill.slice(0, 3), "checked fill is Highlight").toEqual(highlight.slice(0, 3));
  expect(off.fill).not.toEqual(on.fill);
  expect(on.tick.slice(0, 3), "tick is not the fill").not.toEqual(on.fill.slice(0, 3));
  for (const box of [offBox, onBox]) {
    await box.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(box).toBeFocused();
    const p = await paint(box);
    expect(p.outlineStyle, "a focus outline is drawn").not.toBe("none");
    expect(p.outlineOffset, "the outline hugs the box").toBe("0px");
    expect(p.outlineColor.slice(0, 3)).toEqual(highlight.slice(0, 3));
  }
});

test("Checkbox gallery: a parent that flips the prop during a cancelled aria-disabled click ends with the DOM equal to the committed prop", async ({ page }) => {
  const section = await open(page, "light");
  const box = section.locator('[data-fixture="flip-on-click"]').getByRole("checkbox", { name: "Parent flips" });
  await expect(box).not.toBeChecked();
  await box.click({ force: true });
  // The parent's capture listener set the prop to true; the DOM follows the committed prop, not the pre-click state.
  await expect(box).toBeChecked();
  expect(await box.evaluate((el: HTMLInputElement) => el.checked)).toBe(true);
});
