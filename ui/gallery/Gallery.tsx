import { useRef, useState, type ReactNode } from "react";
import { applyAppearance, currentTheme } from "../src/appearance";
import { Badge } from "../src/ui/Badge";
import { ProviderTile } from "../src/ui/ProviderTile";
import { TurnSteps } from "../src/chat/TurnSteps";
import type { Step } from "../src/bridge/store";
import { Button } from "../src/ui/Button";
import { Card } from "../src/ui/Card";
import { ChelaMark } from "../src/ui/ChelaMark";
import { CopyCommand } from "../src/ui/CopyCommand";
import { Disclosure } from "../src/ui/Disclosure";
import { DropSurface } from "../src/ui/DropSurface";
import { Field, FieldArea } from "../src/ui/Field";
import { FileChip, SentPictureTile } from "../src/ui/FileChip";
import { Icon, ICON_NAMES } from "../src/ui/icons";
import { IconButton } from "../src/ui/IconButton";
import { NavItem } from "../src/ui/NavItem";
import { Notice } from "../src/ui/Notice";
import { PageTabs } from "../src/ui/PageTabs";
import { Popover } from "../src/ui/Popover";
import { Dialog } from "../src/ui/Dialog";
import { ScrollFade } from "../src/ui/ScrollFade";
import { RadioRow } from "../src/ui/RadioRow";
import { RowButton } from "../src/ui/RowButton";
import { Progress } from "../src/ui/Progress";
import { Segmented } from "../src/ui/Segmented";
import { Switch } from "../src/ui/Switch";
import { Checkbox } from "../src/ui/Checkbox";
import { Select } from "../src/ui/Select";
import { TipButton } from "../src/ui/Tooltip";

// Developer-only gallery (#375). Its own entry, gallery.html, served by `vite dev` only: `vite build` builds index.html alone, and this
// folder is outside the app's Tailwind `content`, so neither its code nor its CSS can reach a build. Developer English on purpose: no i18n, nothing is logged. Every primitive in ui/src/ui/*.tsx needs a
// <Section primitive="File"> here; Gallery.test.tsx fails when one is missing.

export const GALLERY_MARKER = "chela-dev-gallery";

function Section({ primitive, title, children }: { primitive: string; title?: string; children: ReactNode }) {
  return (
    <section data-primitive={primitive} aria-labelledby={`g-${primitive}`} className="flex flex-col gap-3 rounded-xl border border-card-line bg-card p-4">
      <h2 id={`g-${primitive}`} className="text-15 font-semibold text-fg">{title ?? primitive}</h2>
      {children}
    </section>
  );
}
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="w-28 shrink-0 font-mono text-xs text-muted">{label}</span>
      {children}
    </div>
  );
}

const COLOURS: [string, string][] = [
  ["bg", "bg-bg"], ["panel", "bg-panel"], ["card", "bg-card"], ["raised", "bg-raised"], ["ctl", "bg-ctl"], ["ctl-h", "bg-ctl-h"],
  ["fg", "bg-fg"], ["text2", "bg-text2"], ["muted", "bg-muted"], ["dim", "bg-dim"], ["control", "bg-control"],
  ["seg", "bg-seg"], ["seg-pill", "bg-seg-pill"], ["switch-off", "bg-switch-off"], ["switch-on", "bg-switch-on"],
  ["accent", "bg-accent"], ["accent-h", "bg-accent-h"], ["accent-fg", "bg-accent-fg"], ["ring", "bg-ring"], ["accent-t", "bg-accent-t"],
  ["warn", "bg-warn"], ["bad", "bg-bad"], ["ok", "bg-ok"], ["info", "bg-info"], ["mark-tile", "bg-mark-tile"], ["mark-ink", "bg-mark-ink"],
];
const RADII: [string, string][] = [["sm 6 (inline marks)", "rounded-sm"], ["md 10 (controls)", "rounded-md"], ["xl 12 (cards, notices, menus)", "rounded-xl"], ["2xl 16 (dialogs only)", "rounded-2xl"]];
const SHADOWS: [string, string][] = [["shadow-pop (menus, tooltips)", "shadow-pop"], ["shadow-modal (dialogs)", "shadow-modal"]];
const SIZES: [string, string][] = [["xs 12", "text-xs"], ["sm 14", "text-sm"], ["base 16", "text-base"], ["lg 18", "text-lg"], ["xl 20", "text-xl"], ["2xl 24", "text-2xl"], ["13", "text-13"], ["13.5", "text-13.5"], ["12.5", "text-12.5"]];

function Tokens() {
  return (
    <Section primitive="tokens" title="Tokens (desktop/setup/tokens.css)">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2">
        {COLOURS.map(([name, cls]) => (
          <div key={name} className="flex flex-col gap-1">
            <div className={`h-9 rounded-md border border-line-subtle ${cls}`} />
            <span className="font-mono text-xs text-text2">{name}</span>
          </div>
        ))}
      </div>
      <Row label="radius">
        {RADII.map(([name, cls]) => <div key={name} className={`flex h-12 w-36 items-center justify-center border border-control bg-ctl p-1 text-center text-xs text-text2 ${cls}`}>{name}</div>)}
      </Row>
      <Row label="shadow">
        {SHADOWS.map(([name, cls]) => <div key={name} className={`flex h-14 w-48 items-center justify-center rounded-xl bg-raised text-xs text-text2 ${cls}`}>{name}</div>)}
      </Row>
      <Row label="type">
        {SIZES.map(([name, cls]) => <span key={name} className={`text-fg ${cls}`}>Aa {name}</span>)}
      </Row>
    </Section>
  );
}

function Buttons() {
  return (
    <Section primitive="Button">
      {(["primary", "secondary", "danger", "ghost"] as const).map((variant) => (
        <Row key={variant} label={variant}>
          <Button variant={variant} size="sm">Small</Button>
          <Button variant={variant}>Medium</Button>
          <Button variant={variant} disabled>Disabled</Button>
          <Button variant={variant} aria-disabled="true">Aria-disabled</Button>
          <Button variant={variant} shape="round" aria-label="Round"><Icon name="plus" /></Button>
        </Row>
      ))}
    </Section>
  );
}

function IconButtons() {
  return (
    <Section primitive="IconButton">
      <Row label="default"><IconButton aria-label="Copy"><Icon name="copy" /></IconButton><IconButton aria-label="Settings"><Icon name="settings" /></IconButton></Row>
      <Row label="disabled"><IconButton aria-label="Disabled" disabled><Icon name="x" /></IconButton></Row>
      <Row label="aria-disabled"><IconButton aria-label="Aria-disabled" aria-disabled="true"><Icon name="x" /></IconButton></Row>
    </Section>
  );
}

function Fields() {
  return (
    <Section primitive="Field">
      <Row label="md"><Field aria-label="Default" placeholder="Default" /><Field aria-label="Filled" defaultValue="Filled" /></Row>
      <Row label="sm"><Field size="sm" aria-label="Small" placeholder="Small" /></Row>
      <Row label="disabled"><Field aria-label="Disabled" placeholder="Disabled" disabled /></Row>
      <Row label="invalid"><Field aria-label="Invalid" defaultValue="Invalid" aria-invalid="true" /></Row>
      <Row label="icon"><span className="relative"><span className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted"><Icon name="search" /></span><Field icon aria-label="Search" placeholder="With icon" /></span></Row>
      <Row label="FieldArea"><FieldArea aria-label="Area" placeholder="Multi-line" rows={2} /><FieldArea aria-label="Area invalid" defaultValue="Invalid" aria-invalid="true" rows={2} /></Row>
    </Section>
  );
}

function Selects() {
  return (
    <Section primitive="Select">
      <Row label="default"><Select aria-label="Default" defaultValue="b"><option value="a">Option A</option><option value="b">Option B</option></Select></Row>
      <Row label="disabled"><Select aria-label="Disabled" disabled><option>Disabled</option></Select></Row>
      <Row label="invalid"><Select aria-label="Invalid" aria-invalid="true"><option>Invalid</option></Select></Row>
    </Section>
  );
}

function Notices() {
  return (
    <Section primitive="Notice">
      {(["warn", "bad", "info", "ok"] as const).map((tone) => (
        <div key={tone} className="flex flex-col gap-2">
          <Notice tone={tone}>Card, {tone}: body text stays in the foreground colour.</Notice>
          <Notice tone={tone} title="With a title" action={<Button size="sm" variant="secondary">Action</Button>}>Card with a title and an action.</Notice>
          <Notice tone={tone} shape="strip" action={<IconButton aria-label="Dismiss"><Icon name="x" /></IconButton>}>Strip, {tone}.</Notice>
        </div>
      ))}
    </Section>
  );
}

function Badges() {
  return (
    <Section primitive="Badge">
      <Row label="tones">{(["neutral", "accent", "warn", "caution", "bad", "ok", "inert"] as const).map((tone) => <Badge key={tone} tone={tone}>{tone}</Badge>)}</Row>
      <Row label="Allow all">
        <Badge tone="caution"><Icon name="alert" size={12} />Allow all</Badge>
        <span className="inline-flex text-warn"><span aria-hidden="true" title="Allow all"><Icon name="alert" size={14} /></span><span className="sr-only">Allow all</span></span>
      </Row>
    </Section>
  );
}

const OPTIONS = [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }, { value: "c", label: "Gamma" }] as const;
const SIZE_OPTIONS = [{ value: "s", label: "S", ariaLabel: "Small" }, { value: "m", label: "M", ariaLabel: "Medium" }, { value: "l", label: "L", ariaLabel: "Large" }] as const;

function Segments() {
  const [radio, setRadio] = useState<"a" | "b" | "c">("a");
  const [toggle, setToggle] = useState<"a" | "b" | "c">("b");
  const [size, setSize] = useState<"s" | "m" | "l">("m");
  return (
    <Section primitive="Segmented">
      <Row label="radio"><Segmented kind="radio" name="g-radio" aria-label="Radio" options={OPTIONS} value={radio} onChange={setRadio} /></Row>
      <Row label="toggle"><Segmented kind="toggle" aria-label="Toggle" options={OPTIONS} value={toggle} onChange={setToggle} /></Row>
      <Row label="fixed"><Segmented kind="radio" name="g-fixed" aria-label="Fixed" fixed options={SIZE_OPTIONS} value={size} onChange={setSize} /></Row>
    </Section>
  );
}

function Switches() {
  const [on, setOn] = useState(true);
  const [off, setOff] = useState(false);
  const [small, setSmall] = useState(true);
  return (
    <Section primitive="Switch">
      <Row label="md off / on"><Switch aria-label="Off" checked={off} onChange={setOff} /><Switch aria-label="On" checked={on} onChange={setOn} /></Row>
      <Row label="sm off / on"><Switch size="sm" aria-label="Small off" checked={false} onChange={() => {}} /><Switch size="sm" aria-label="Small on" checked={small} onChange={setSmall} /></Row>
      <Row label="disabled"><Switch aria-label="Disabled off" checked={false} onChange={() => {}} disabled /><Switch aria-label="Disabled on" checked onChange={() => {}} disabled /></Row>
      <Row label="focus (Tab)"><span className="text-13 text-muted">Tab to a switch: a 2px outline inside the track, in the ink that contrasts with it (no gap).</span></Row>
      <Row label="label + hint"><Switch label="Notifications" description="Tell me when a task needs me or finishes." checked={on} onChange={setOn} /></Row>
      <Row label="sm + label"><Switch size="sm" label="Show hidden (2)" checked={small} onChange={setSmall} /></Row>
      <Row label="disabled + label"><Switch label="Sound" description="Not available here." checked={false} onChange={() => {}} disabled /></Row>
    </Section>
  );
}

/** Test fixture (e2e/checkbox.spec.ts): a parent that sets the prop to true from its own capture listener while an aria-disabled click is cancelled. */
function FlipOnClick() {
  const [on, setOn] = useState(false);
  return <div data-fixture="flip-on-click" onClickCapture={() => setOn(true)}><Checkbox aria-label="Parent flips" checked={on} onChange={setOn} aria-disabled="true" /></div>;
}

function Checkboxes() {
  const [a, setA] = useState(false);
  const [b, setB] = useState(true);
  const [c, setC] = useState(true);
  return (
    <Section primitive="Checkbox">
      <Row label="off / on"><Checkbox aria-label="Off" checked={a} onChange={setA} /><Checkbox aria-label="On" checked={b} onChange={setB} /></Row>
      <Row label="disabled"><Checkbox aria-label="Disabled off" checked={false} onChange={() => {}} disabled /><Checkbox aria-label="Disabled on" checked onChange={() => {}} disabled /></Row>
      <Row label="aria-disabled"><Checkbox aria-label="Not available off" checked={false} onChange={() => {}} aria-disabled="true" /><Checkbox aria-label="Not available on" checked onChange={() => {}} aria-disabled="true" /></Row>
      <Row label="parent flips"><FlipOnClick /></Row>
      <Row label="focus (Tab)"><span className="text-13 text-muted">Tab to a box: the border turns to the ring colour with a 1px edge outside it (no gap).</span></Row>
      <Row label="label"><Checkbox label="Claude Code, 42 chats" checked={c} onChange={setC} /></Row>
      <Row label="label (TH)"><Checkbox label="แสดงงานที่ซ่อนไว้ (2)" description="ไม่พบบนเครื่องนี้" checked={false} onChange={() => {}} /></Row>
      <Row label="label + hint"><Checkbox label="Codex" description="Not found on this Mac." checked={false} onChange={() => {}} aria-disabled="true" /></Row>
      <Row label="disabled + label"><Checkbox label="Already imported" checked onChange={() => {}} disabled /></Row>
    </Section>
  );
}

function Progresses() {
  return (
    <Section primitive="Progress">
      <Row label="none"><Progress className="w-80" value={0} max={4} label="Jobs done" valueText="0 of 4 done" /></Row>
      <Row label="part"><Progress className="w-80" value={1} max={4} label="Jobs done" valueText="1 of 4 done" /></Row>
      <Row label="all"><Progress className="w-80" value={4} max={4} label="Jobs done" valueText="4 of 4 done" /></Row>
    </Section>
  );
}

function FileChips() {
  const long = "reports/2026/quarterly-summary-of-supplier-invoices-final-revised-copy.csv";
  const none = () => {};
  const [modal, setModal] = useState<"picture" | null>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const close = () => setModal(null);
  return (
    <Section primitive="FileChip">
      <Row label="plain"><ul className="m-0 flex list-none gap-1.5 p-0"><FileChip name="expenses.csv" /></ul></Row>
      <Row label="tag"><ul className="m-0 flex list-none gap-1.5 p-0"><FileChip name="Invoice.pdf" tag="Name only" /></ul></Row>
      <Row label="removable"><ul className="m-0 flex list-none gap-1.5 p-0"><FileChip name="expenses.csv" onRemove={none} removeLabel="Remove expenses.csv" /></ul></Row>
      <Row label="tag + remove"><ul className="m-0 flex list-none gap-1.5 p-0"><FileChip name="Invoice.pdf" tag="Name only" onRemove={none} removeLabel="Remove Invoice.pdf" /></ul></Row>
      <Row label="picture without a preview"><ul className="m-0 flex list-none gap-1.5 p-0"><FileChip name="diagram.png" picture detail="2400×1600" /></ul></Row>
      <Row label="thumbnail + remove"><ul className="m-0 flex list-none gap-1.5 p-0"><FileChip name="diagram.png" picture detail="2400×1600" thumbnail={new URL("./attachment-picture.svg", import.meta.url).href} onPreview={(button) => { setOpener(button); setModal("picture"); }} previewLabel="Preview diagram.png" onRemove={none} removeLabel="Remove diagram.png" /><FileChip name="notes.md" detail="3 KB" onRemove={none} removeLabel="Remove notes.md" /></ul></Row>
      <Row label="large picture in chat"><ul className="m-0 flex list-none p-0"><SentPictureTile name="diagram.png" label="Preview sent diagram.png" width={2400} height={1600} src={new URL("./attachment-picture.svg", import.meta.url).href} loading={null} onLoad={none} onError={none} onPreview={(button) => { setOpener(button); setModal("picture"); }} /></ul></Row>
      <Row label="unavailable"><ul className="m-0 flex list-none gap-1.5 p-0"><FileChip name="diagram.png" picture gone="Unavailable" onRemove={none} removeLabel="Remove diagram.png" /></ul></Row>
      <Row label="long name"><ul className="m-0 flex w-72 list-none p-0"><FileChip name={long} tag="Name only" onRemove={none} removeLabel={`Remove ${long}`} /></ul></Row>
      <Row label="outside folder">
        <Card as="section" aria-labelledby="g-outside-title" aria-describedby="g-outside-description" size="13" pad="sm" className="space-y-2">
          <h2 id="g-outside-title" className="m-0 font-semibold">Add <bdi>budget.csv</bdi> from outside this task's folder?</h2>
          <p id="g-outside-description" className="m-0 text-text2">If you add this file, chela will read it for this message and send its text to the AI service.</p>
          <div className="flex justify-end gap-2"><Button variant="secondary" size="sm">Cancel</Button><Button size="sm">Add file</Button></div>
        </Card>
      </Row>
      <Row label="model warning"><Notice tone="warn" action={<Button variant="secondary" size="sm">Choose model</Button>}><bdi>deepseek-v4.1-flash</bdi> can't see pictures. Switch to a model that can, or remove the picture.</Notice></Row>
      {modal === "picture" && <Dialog label="Preview diagram.png" opener={opener} onClose={close} width="wide">
        <div className="space-y-3 p-4">
          <h2 className="m-0 text-sm font-semibold">diagram.png</h2>
          <div className="relative grid h-[min(56vh,36rem)] place-items-center overflow-hidden rounded-md bg-bg">
            <img src={new URL("./attachment-picture.svg", import.meta.url).href} alt="Diagram with a mountain silhouette" className="absolute inset-0 size-full object-contain" />
          </div>
          <p className="m-0 text-xs text-muted">2,400 × 1,600 pixels</p>
          <div className="flex justify-end"><Button variant="secondary" size="sm" onClick={close}>Close</Button></div>
        </div>
      </Dialog>}
    </Section>
  );
}
function DropSurfaces() {
  return (
    <Section primitive="DropSurface">
      <Row label="with hint"><DropSurface className="h-40 w-96" title="Drop files to add them" hint="Files in Invoices · up to 10" /></Row>
      <Row label="title only"><DropSurface className="h-32 w-96" title="Drop files to add them" /></Row>
    </Section>
  );
}
function Disclosures() {
  const [a, setA] = useState(true);
  const [b, setB] = useState(false);
  return (
    <Section primitive="Disclosure">
      <Row label="open + count"><Disclosure className="w-80" label="Project skills" count={2} open={a} onToggle={() => setA(!a)}><p className="px-2 text-13 text-muted">The group's body.</p></Disclosure></Row>
      <Row label="closed + count"><Disclosure className="w-80" label="Other source" count={1} open={b} onToggle={() => setB(!b)}><p className="px-2 text-13 text-muted">The group's body.</p></Disclosure></Row>
      <Row label="no count"><Disclosure className="w-80" label="Without a count" open={false} onToggle={() => {}}><span /></Disclosure></Row>
      <Row label="row, open"><Disclosure variant="row" className="w-80" label="Show details" open onToggle={() => {}}><pre className="ms-2 rounded-md border border-line-subtle bg-ctl px-2 py-1 font-mono text-12.5 text-fg">git status --short</pre></Disclosure></Row>
      <Row label="row, closed"><Disclosure variant="row" className="w-80" label="Show details" open={false} onToggle={() => {}}><span /></Disclosure></Row>
      <Row label="focus (Tab)"><span className="text-13 text-muted">Tab to a header: an inset 2px ring, no gap.</span></Row>
    </Section>
  );
}

function NavItems() {
  return (
    <Section primitive="NavItem">
      <Row label="expanded">
        <nav aria-label="NavItem gallery, expanded" className="flex w-56 flex-col gap-0.5 rounded-md bg-panel p-2">
          <NavItem icon="compose" label="New task" />
          <NavItem icon="search" label="Search" hint="⌘K" />
          <NavItem icon="list" label="Tasks (current)" current />
          <NavItem icon="bot" label="Bots" name="Bots, 1 unread" dot />
          <NavItem icon="slash" label="Skills" />
          <NavItem icon="diff" label="Changes" name="Changes, 3 files" count={3} />
          <NavItem label="Review the plan" name="Review the plan, Allow all" tooltip="Allow all"
            trailing={<span aria-hidden="true" className="shrink-0 text-warn"><Icon name="alert" size={14} /></span>} />
          <NavItem icon="settings" label="Disabled, with a reason" reason="Two tasks are open. Close one to start another." />
        </nav>
      </Row>
      <Row label="collapsed">
        <nav aria-label="NavItem gallery, collapsed" className="flex w-14 flex-col items-center gap-0.5 rounded-md bg-panel p-2">
          <NavItem icon="compose" label="New task" collapsed />
          <NavItem icon="list" label="Tasks" collapsed current />
          <NavItem icon="bot" label="Bots" name="Bots, 1 unread" collapsed dot />
          <NavItem icon="diff" label="Changes" name="Changes, 3 files" collapsed count={3} />
          <NavItem icon="settings" label="Settings" collapsed reason="Not available right now." />
        </nav>
      </Row>
      <Row label="focus (Tab)"><span className="text-13 text-muted">Hover: ctl fill. Tab: an inset 2px ring, no gap. Collapsed rows show a tooltip.</span></Row>
    </Section>
  );
}

function RowButtons() {
  return (
    <>
    <Section primitive="RadioRow">
      <div role="radiogroup" aria-label="RadioRow" className="flex w-80 flex-col gap-px">
        <RadioRow checked name="claude-sonnet-5" note="Claude" />
        <RadioRow checked={false} tabIndex={-1} name="gpt-6.2" note="ChatGPT" />
        <RadioRow checked={false} tabIndex={-1} blocked name="claude-opus-5" note="Claude" tag={<Badge tone="inert">New task only</Badge>} />
      </div>
    </Section>
    <Section primitive="RowButton">
      <Row label="in a list">
        <Card as="ul" variant="list" size="sm" className="w-80">
          <li><RowButton><bdi dir="ltr" className="font-mono text-xs">review:quick</bdi></RowButton></li>
          <li><RowButton><bdi dir="ltr" className="font-mono text-xs">format</bdi><span className="text-xs text-muted">Project skill</span></RowButton></li>
          <li><RowButton selected><bdi dir="ltr" className="font-mono text-xs">selected</bdi></RowButton></li>
          <li><RowButton disabled><bdi dir="ltr" className="font-mono text-xs">disabled</bdi></RowButton></li>
        </Card>
      </Row>
      <Row label="focus (Tab)"><span className="text-13 text-muted">Hover: ctl-h fill. Tab: an inset 2px ring, no gap.</span></Row>
    </Section>
    </>
  );
}

function Cards() {
  const [pick, setPick] = useState("th");
  const [chosen, setChosen] = useState<string | null>("b");
  return (
    <Section primitive="Card">
      <Row label="plain md + header"><Card as="section" aria-label="Plain card" header={<h3 className="text-sm font-semibold">Changed files</h3>} className="w-80"><p className="mt-2 text-13 text-muted">3 files changed in this task.</p></Card></Row>
      <Row label="pad xs / sm / md / lg">
        {(["xs", "sm", "md", "lg"] as const).map((pad) => <Card key={pad} pad={pad} size="13" tone="text2">pad {pad}</Card>)}
      </Row>
      <Row label="list">
        <Card as="ul" variant="list" size="sm" className="w-80">
          <li className="flex justify-between px-4 py-2"><span>Claude Code</span><span className="text-xs text-muted">Loaded</span></li>
          <li className="flex justify-between px-4 py-2"><span>Folder</span><span className="text-xs text-muted">Loaded</span></li>
        </Card>
      </Row>
      <Row label="interactive">
        <Card as="button" variant="interactive" className="flex w-56 flex-col gap-1" onClick={() => {}}><span className="text-13.5 font-semibold">Rest / hover / focus</span><span className="text-xs text-muted">Hover: border ring/45. Tab: border ring + 1px edge.</span></Card>
        <Card as="button" variant="interactive" selected className="flex w-56 flex-col gap-1" aria-pressed onClick={() => {}}><span className="text-13.5 font-semibold">Selected</span><span className="text-xs text-muted">Border = ring.</span></Card>
        <Card as="button" variant="interactive" aria-disabled="true" className="flex w-56 flex-col gap-1"><span className="text-13.5 font-semibold">Disabled</span><span className="text-xs text-muted">Content at .6.</span></Card>
      </Row>
      <Row label="selectable (radio)">
        <div role="radiogroup" aria-label="Gallery language" className="flex w-72 flex-col gap-2">
          {[["th", "Selected / not selected"], ["en", "English"], ["ja", "Keyboard focus: border + edge, no gap"]].map(([code, text]) => (
            <Card as="label" variant="selectable" key={code} size="sm" className="flex items-center gap-3">
              <input type="radio" name="g-card" value={code} checked={pick === code} onChange={() => setPick(code!)} className="peer sr-only" />
              <span aria-hidden="true" className="grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-ring peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-ring" />
              <span>{text}</span>
            </Card>
          ))}
        </div>
      </Row>
      <Row label="dashed">
        <Card variant="dashed" pad="lg" size="13" className="w-56 text-center">Empty state</Card>
        <Card as="button" variant="dashed" className="w-56" onClick={() => setChosen(chosen === null ? "b" : null)}>+ Add tile</Card>
        <Card as="button" variant="dashed" aria-disabled="true" className="w-56">+ Disabled tile</Card>
      </Row>
    </Section>
  );
}

function Tabs() {
  const [active, setActive] = useState<"one" | "two" | "three">("one");
  return (
    <Section primitive="PageTabs">
      <PageTabs group="g-tabs" label="Gallery tabs" active={active} onChange={setActive} focusPanel
        tabs={[{ id: "one", label: "One" }, { id: "two", label: "Two" }, { id: "three", label: "Three" }]}>
        <p className="text-13 text-text2">Panel for {active}.</p>
      </PageTabs>
    </Section>
  );
}

function Tooltips() {
  return (
    <Section primitive="Tooltip" title="Tooltip (TipButton)">
      <Row label="label (hover / focus)"><TipButton label="Copy the link" side="above-start" className="grid size-8 place-items-center rounded-md hover:bg-ctl-h" aria-label="Copy the link"><Icon name="copy" /></TipButton></Row>
      <Row label="disabled + reason"><TipButton label="Send" reason="Write a message first" side="above-start" className="grid size-8 place-items-center rounded-md text-dim" aria-label="Send"><Icon name="plus" /></TipButton></Row>
    </Section>
  );
}

function Popovers() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <Section primitive="Popover">
      <Row label="open / closed">
        <Button variant="secondary" aria-haspopup="dialog" aria-expanded={anchor !== null} onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}>{anchor ? "Close popover" : "Open popover"}</Button>
      </Row>
      {anchor && <Popover anchor={anchor} label="Gallery popover" onClose={() => setAnchor(null)} width={260}><p className="p-2 text-13 text-text2">Popover: rounded-xl, shadow-pop, Esc closes.</p></Popover>}
    </Section>
  );
}

function Dialogs() {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <Section primitive="Dialog">
      <Row label="open / closed">
        <Button ref={opener} variant="secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>Open dialog</Button>
      </Row>
      {open && (
        <Dialog label="Gallery dialog" onClose={() => { setOpen(false); opener.current?.focus(); }}>
          <div className="flex flex-col gap-3 px-5 py-4">
            <h2 className="m-0 text-lg font-bold">Dialog</h2>
            <p className="m-0 text-13.5 text-text2">Dialog: rounded-2xl, shadow-modal, the page behind is inert, Tab stays inside, Esc closes.</p>
            <div className="flex gap-2"><Button data-autofocus="" onClick={() => { setOpen(false); opener.current?.focus(); }}>Done</Button></div>
          </div>
        </Dialog>
      )}
    </Section>
  );
}

function Fades() {
  return (
    <Section primitive="ScrollFade">
      <ScrollFade className="h-24 rounded-md border border-line-subtle bg-raised p-2">
        {Array.from({ length: 12 }, (_, i) => <div key={i} className="py-1 text-13 text-text2">Row {i + 1}</div>)}
      </ScrollFade>
    </Section>
  );
}

function Marks() {
  return (
    <Section primitive="ChelaMark">
      <Row label="sizes"><ChelaMark size={16} /><ChelaMark size={24} /><ChelaMark size={48} /><ChelaMark size={96} /></Row>
      <Row label="pinch (a working turn's author line only)"><ChelaMark size={20} pinch /><ChelaMark size={48} pinch /></Row>
    </Section>
  );
}

function ProviderTiles() {
  return (
    <Section primitive="ProviderTile">
      <Row label="letters">{["G", "C", "A", "Z"].map((letter) => <ProviderTile key={letter} letter={letter} />)}</Row>
      <Row label="in a disabled chip"><span className="group inline-flex items-center gap-1.5 text-12.5 text-text2" aria-disabled="true"><ProviderTile letter="G" />gpt-6.2-sol</span></Row>
    </Section>
  );
}

const STEPS: Step[] = [
  { id: "1", name: "grep_search", detail: { kind: "search" }, status: "ok", startedAt: 0, endedAt: 1400 },
  { id: "2", name: "read_file", detail: { kind: "read", subject: "sales-2026-12.xlsx" }, status: "ok", startedAt: 1400, endedAt: 2700 },
  { id: "3", name: "bash", detail: { kind: "command", subject: "python3" }, command: "python3 report.py --month 2026-12", status: "error", reason: { code: "exit", exit: 2 }, startedAt: 2700, endedAt: 4000 },
  { id: "4", name: "edit_file", detail: { kind: "edit", subject: "report.md", added: 12, removed: 3 }, status: "ok", startedAt: 4000, endedAt: 5000 },
  { id: "5", name: "bash", detail: { kind: "command", subject: "python3" }, status: "running", startedAt: 5000, endedAt: null },
];

const COMMAND_STATES: Step["status"][] = ["running", "ok", "error", "stopped", "unknown"];
const commandSteps = (subject?: string): Step[] => COMMAND_STATES.map((status) => ({
  id: status, name: "bash", detail: { kind: "command", subject }, status, startedAt: 0, endedAt: status === "running" ? null : 1000,
}));

function ChatSteps() {
  return (
    <Section primitive="TurnSteps">
      <Row label="running">
        <div className="w-96"><TurnSteps steps={STEPS} summary={null} running since={Date.now() - 29_000} status={{ kind: "step", label: "Running a command…", category: "step:command" }} clean={false} /></div>
      </Row>
      <Row label="command states, with program">
        <div className="w-96"><TurnSteps steps={commandSteps("swift")} summary={null} running since={null} status={null} clean={false} /></div>
      </Row>
      <Row label="command states, without program">
        <div className="w-96"><TurnSteps steps={commandSteps()} summary={null} running since={null} status={null} clean={false} /></div>
      </Row>
      <Row label="done">
        <div className="w-96"><TurnSteps steps={STEPS.slice(0, 4)} summary={{ seconds: 9, steps: 4, failed: 1 }} running={false} since={null} status={null} clean /></div>
      </Row>
      <Row label="waiting">
        <div className="w-96"><TurnSteps steps={STEPS.slice(0, 2)} summary={null} running since={Date.now() - 12_000} status={{ kind: "waiting", label: "Waiting for your OK", category: "waiting" }} clean={false} /></div>
      </Row>
    </Section>
  );
}

function Commands() {
  return (
    <Section primitive="CopyCommand">
      <Row label="idle"><CopyCommand command="chela mcp list" /></Row>
    </Section>
  );
}

function Icons() {
  return (
    <Section primitive="icons" title="Icons">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2">
        {ICON_NAMES.map((name) => <div key={name} className="flex flex-col items-center gap-1 text-text2"><Icon name={name} size={20} /><span className="font-mono text-xs">{name}</span></div>)}
      </div>
    </Section>
  );
}

const hashParams = () => new URLSearchParams(location.hash.slice(1));

export function Gallery() {
  const embedded = hashParams().has("embed");
  const [theme, setTheme] = useState<"dark" | "light" | "system">(currentTheme());
  const [view, setView] = useState<"single" | "side">("single");
  const chooseTheme = (next: "dark" | "light" | "system") => { applyAppearance({ theme: next }); setTheme(next); };
  const frame = (th: "dark" | "light") => (
    <iframe key={th} title={`Gallery, ${th}`} src={`${location.pathname}#th=${th}&embed=1`} className="h-[80vh] min-w-0 flex-1 rounded-xl border border-line-subtle" />
  );
  return (
    <div data-gallery={GALLERY_MARKER} className="h-full overflow-auto bg-bg p-5 text-fg">
      <main className="mx-auto flex max-w-5xl flex-col gap-4">
        <header className="flex flex-wrap items-center gap-4">
          <ChelaMark size={28} />
          <h1 className="text-xl font-semibold">Design gallery (dev only)</h1>
          {!embedded && (
            <>
              <Segmented kind="radio" name="g-theme" aria-label="Theme" options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "System" }]} value={theme} onChange={chooseTheme} />
              <Segmented kind="radio" name="g-view" aria-label="View" options={[{ value: "single", label: "Single" }, { value: "side", label: "Light and dark side by side" }]} value={view} onChange={setView} />
            </>
          )}
        </header>
        {!embedded && view === "side" ? (
          <div className="flex gap-3">{frame("light")}{frame("dark")}</div>
        ) : (
          <>
            <Tokens /><Buttons /><IconButtons /><Fields /><Selects /><Notices /><Badges /><Segments /><Switches /><Checkboxes /><Cards /><FileChips /><DropSurfaces /><Disclosures />
      <Progresses /><RowButtons /><NavItems /><Tabs /><Tooltips /><Popovers /><Dialogs /><Fades /><Marks /><ProviderTiles /><ChatSteps /><Commands /><Icons />
          </>
        )}
      </main>
    </div>
  );
}
