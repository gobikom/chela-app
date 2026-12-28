import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { hasNativePicker, pickFolder, PICKER_FAILED, PICKER_WAIT } from "../bridge/desktop";
import { spoofable } from "../bridge/management";
import { useOwner } from "../bridge/owner";
import { Icon } from "../ui/icons";
import { useSafetyActions } from "../chat/SafetyChange";
import { AllowAllChip } from "./AllowAll";
import { useSection } from "./AppShell";
import { basename, midTrunc } from "./folder";
import { PopoverPanel } from "./PopoverPanel";
import { TaskSafetyMenu } from "./TaskSafetyMenu";
import { usePickerWait } from "./usePickerWait";
import { usePreferences } from "./preferences";
import { SAFETY_CHOICES, useAskAvailable, useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";
import { Button, CHIP_DISABLED, FOCUS_INSET } from "../ui/Button";
import { Field } from "../ui/Field";
import { Badge } from "../ui/Badge";
import { ScrollFade } from "../ui/ScrollFade";
import { Switch } from "../ui/Switch";

export const CHIP_GROUP = "inline-flex max-w-full items-center rounded-md border border-line-subtle bg-bg";
const CHIP_BUTTON = `inline-flex min-h-8 max-w-[190px] items-center gap-[5px] whitespace-nowrap rounded-md px-2 text-12.5 text-text2 hover:bg-ctl-h hover:text-fg ${CHIP_DISABLED} ${FOCUS_INSET}`;
const OPTION = "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-start text-13 text-fg hover:bg-ctl-h focus-visible:-outline-offset-2";
const NOTE = "px-2.5 py-1 text-xs text-muted";
const HEADING = "px-2.5 pt-1.5 text-11.5 font-bold uppercase tracking-[.04em] text-muted";
const KEY_SAFETY: Record<SafetyChoice, { title: string; desc: string }> = {
  "read-only": { title: "safety.read_only", desc: "safety.read_only_desc" },
  "workspace-write": { title: "safety.workspace_write", desc: "safety.workspace_write_desc" },
};

// The desktop window is never narrower than 960px, so the app always gets two columns; one column is for narrow web views
// and keeps the "more below" fade instead (#421).
const TWO_COLUMNS = "(min-width: 700px)";
function subscribeWide(notify: () => void) {
  const query = window.matchMedia?.(TWO_COLUMNS);
  query?.addEventListener?.("change", notify);
  return () => query?.removeEventListener?.("change", notify);
}
const wideNow = () => window.matchMedia?.(TWO_COLUMNS).matches ?? true;

function Caret() {
  return <span aria-hidden="true" className="text-10 text-dim">▾</span>;
}

/** What the folder chip says: the folder's last segment, or a prompt to choose one. */
function folderText(folder: string | null, choose: string, unshown: string): string {
  return folder === null || folder === "" ? choose : spoofable(folder) ? unshown : basename(folder);
}

/**
 * The Home composer's context chips (v6 P0-2): "📁 folder · 🛡 Safety". Both open one popover with the recent folders,
 * Choose folder… (the native picker, when this window has one) or a typed path (when it has not), and the Safety radios.
 * Full access is never offered. The bridge validates the folder when the task is created.
 * Folder | Safety sit side by side when the window is wide enough (each its own scroll area), so Safety is never hidden
 * under the fold; in one column a fade at the bottom shows while more is below (#421).
 */
export function ContextChips({ folder, recent, onFolder, disabled = false, describedBy }: {
  folder: string | null;
  recent: string[];
  onFolder: (folder: string) => void;
  /** A create is waiting: the choice is frozen until its answer. */
  disabled?: boolean;
  /** The id of the Home error that is about the folder, so the chip points at it. */
  describedBy?: string;
}) {
  const { t } = useTranslation();
  const mode = useSafetyMode();
  const wide = useSyncExternalStore(subscribeWide, wideNow, () => true);
  const columns = wide && mode === "choose";
  // Crossing 700px swaps the layout, which remounts the controls: the focused one is found again by its key and refocused,
  // so focus never falls to the body under the person's hands. Read during render because the old node is gone by commit.
  const shownColumns = useRef(columns);
  const refocus = useRef<{ key: string; caret: [number, number] | null } | null>(null);
  if (shownColumns.current !== columns) {
    shownColumns.current = columns;
    const active = document.activeElement;
    const key = active instanceof HTMLElement && document.querySelector('[role="dialog"]')?.contains(active) ? active.getAttribute("data-focus-key") : null;
    refocus.current = key === null ? null : { key, caret: active instanceof HTMLInputElement && active.selectionStart !== null && active.selectionEnd !== null ? [active.selectionStart, active.selectionEnd] : null };
  }
  useLayoutEffect(() => {
    const saved = refocus.current;
    refocus.current = null;
    if (saved === null) return;
    const same = Array.from(document.querySelectorAll<HTMLElement>("[data-focus-key]")).find((el) => el.getAttribute("data-focus-key") === saved.key);
    if (!same || document.activeElement === same) return;
    same.focus();
    if (saved.caret && same instanceof HTMLInputElement) same.setSelectionRange(saved.caret[0], saved.caret[1]);
  }, [columns]);
  const { preset, setPreset, ask, setAsk, allowAll, setAllowAll, menuAsked, menuShown } = useSafetyChoice();
  const askAvailable = useAskAvailable();
  const preferences = usePreferences();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  const canPick = hasNativePicker();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [waiting, recheckWait] = usePickerWait();
  const alive = useRef(true);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  // A create froze the choice: the popover has nothing left to offer.
  useEffect(() => { if (disabled) closeToChip(true); }, [disabled]); // eslint-disable-line react-hooks/exhaustive-deps

  const safetyChip = useRef<HTMLButtonElement>(null);
  const toAllowAll = useRef(false);
  // Settings asked for this menu: it opens with "Allow all" focused and nothing picked. Put off one tick, after Home's own focus.
  useEffect(() => {
    if (!menuAsked || disabled) return;
    const timer = setTimeout(() => {
      menuShown();
      if (!safetyChip.current) return;
      toAllowAll.current = true;
      setAnchor(safetyChip.current);
    }, 0);
    return () => clearTimeout(timer);
  }, [menuAsked, disabled, menuShown]);
  useEffect(() => {
    if (!anchor || !toAllowAll.current) return;
    toAllowAll.current = false;
    document.querySelector<HTMLElement>('[data-focus-key="safety:allow-all"]')?.focus();
  }, [anchor]);

  const toggle = (event: { currentTarget: HTMLElement }) => {
    const next = event.currentTarget;
    setError(null);
    setAnchor((now) => (now === next ? null : next));
  };
  const open = anchor !== null;
  // Closing a popover that holds focus must not strand it on the page: it goes back to the chip that opened it.
  // `onlyIfInside`: when the close was not the person's (a create froze the choice), leave focus alone unless it was in the popover.
  function closeToChip(onlyIfInside = false) {
    const chip = anchor;
    const inside = (document.activeElement && document.querySelector('[role="dialog"]')?.contains(document.activeElement)) === true;
    setAnchor(null);
    if (chip && (!onlyIfInside || inside)) setTimeout(() => { if (alive.current) chip.focus(); }, 0);
  }

  // After each pick, Choose folder… waits out the picker's cooldown, disabled with a fixed reason (#242); the
  // desktop's "not now" refusal (`wait`) shows the same reason, never an error or a silent cancel.
  async function choose() {
    if (waiting) return;
    const opener = anchor; // the chip that opened the shared dialog (Folder or Safety)
    setError(null);
    setPicking(true);
    const picked = await pickFolder();
    if (!alive.current) return;
    setPicking(false);
    recheckWait();
    if (picked.kind === "picked") {
      onFolder(picked.path);
      setAnchor(null);
    } else if (picked.kind === "failed") setError(PICKER_FAILED);
    // The system dialog took focus away: it comes back to the chip that opened this dialog, whatever the dialog did.
    opener?.focus();
  }
  function applyTyped() {
    const value = typed.trim();
    if (value === "") {
      setError("folder.error.empty");
      field.current?.focus();
      return;
    }
    setError(null);
    onFolder(value);
    setTyped("");
    closeToChip();
  }

  const folderName = folderText(folder, t("ctx.choose_short"), t("ctx.folder_unshown"));
  const level = t(`safety.short.${allowAll ? "allow-all" : preset}`);
  const errorId = `${id}-error`;
  const waitId = `${id}-wait`;
  const folderSection = (
    <>
    <span className={HEADING}>{t("ctx.folder_label")}</span>
    {recent.length > 0 && (
      <>
        <span id={`${id}-recent`} className={NOTE}>{t("ctx.recent")}</span>
        <div role="radiogroup" aria-labelledby={`${id}-recent`} className="flex flex-col gap-px">
          {recent.map((path, index) => {
            // A name that could fake a gap or a break is never drawn: the row says so, and stays choosable.
            const hidden = spoofable(path);
            const label = hidden ? t("ctx.folder_unshown_n", { number: index + 1 }) : path;
            return (
            <label key={path} title={hidden ? undefined : path} className={`${OPTION} cursor-pointer has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-ring`}>
              <input type="radio" name={`${id}-folder`} value={path} data-focus-key={`folder:${path}`} aria-label={label} checked={path === folder}
                onChange={() => { onFolder(path); closeToChip(); }} className="peer sr-only" />
              <span aria-hidden="true" className="text-accent-t"><Icon name="folder" size={16} /></span>
              <span className="min-w-0 flex-1 leading-[1.35]">
                <span className="block truncate">{hidden ? label : basename(path)}</span>
                {!hidden && <span className="block truncate font-mono text-xs text-muted"><bdi dir="ltr">{midTrunc(path)}</bdi></span>}
              </span>
              <span aria-hidden="true" className="text-accent-t opacity-0 peer-checked:opacity-100">✓</span>
            </label>
            );
          })}
        </div>
      </>
    )}
    {canPick ? (
      <>
        <button type="button" data-focus-key="choose" className={`${OPTION} disabled:cursor-not-allowed disabled:text-dim`} disabled={picking || waiting}
          aria-describedby={waiting ? waitId : undefined} onClick={() => void choose()}>
          <Icon name="folder" size={16} />
          {t("ctx.choose")}
        </button>
        {waiting && <p id={waitId} className={NOTE}>{t(PICKER_WAIT)}</p>}
      </>
    ) : (
      <div className="flex flex-col gap-1 px-2.5 py-1.5">
        <label htmlFor={`${id}-path`} className="text-xs text-muted">{t("newtask.type")}</label>
        <div className="flex gap-1.5">
          <Field ref={field} id={`${id}-path`} data-focus-key="path" type="text" size="sm" value={typed} autoComplete="off" autoCapitalize="off" spellCheck={false}
            placeholder="~/Documents/my-project" dir="ltr"
            aria-invalid={error !== null} aria-describedby={error ? errorId : undefined}
            onChange={(event) => { setTyped(event.target.value); setError(null); }}
            onKeyDown={(event) => {
              // An Enter that confirms an input-method choice (a Thai folder name) is not "use this folder".
              if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              applyTyped();
            }}
            className="min-w-0 flex-1" />
          <Button variant="secondary" size="sm" className="shrink-0" data-focus-key="use-path" onClick={applyTyped}>
            {t("ctx.use_path")}
          </Button>
        </div>
      </div>
    )}
    {error && <p id={errorId} role="alert" className="px-2.5 py-1 text-xs text-warn">{t(error)}</p>}
    </>
  );
  const safetySection = mode === "choose" ? (
    <>
    {mode === "choose" && (
      <>
        {!columns && <div aria-hidden="true" className="mx-1 my-1 border-t border-line" />}
        <span id={`${id}-safety`} className={HEADING}>{t("ctx.safety_label")}</span>
        <div role="radiogroup" aria-labelledby={`${id}-safety`} className="flex flex-col gap-px">
          {SAFETY_CHOICES.map((choice) => (
            <label key={choice} className="flex cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-13 hover:bg-ctl-h has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-ring">
              <input type="radio" name={`${id}-safety-choice`} value={choice} data-focus-key={`safety:${choice}`} checked={!allowAll && preset === choice}
                aria-labelledby={`${id}-${choice}-t`} aria-describedby={`${id}-${choice}-d`}
                onChange={() => { setAllowAll(false); setPreset(choice); preferences?.change({ sandbox: choice }); }}
                className="peer sr-only" />
              <span aria-hidden="true" className="mt-[3px] grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-ring peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-ring" />
              <span className="min-w-0 leading-[1.4]">
                <span id={`${id}-${choice}-t`} className="font-semibold">
                  {t(KEY_SAFETY[choice].title)}
                  {choice === "workspace-write" && (
                    <Badge tone="accent" className="ms-1.5">{t("safety.recommended")}</Badge>
                  )}
                </span>
                <span id={`${id}-${choice}-d`} className="block text-xs text-muted">{t(KEY_SAFETY[choice].desc)}</span>
              </span>
            </label>
          ))}
          {/* Apart from the two levels, and never saved: it is a pick for the next task, confirmed when it is sent. */}
          <div aria-hidden="true" className="mx-1 my-1 border-t border-line" />
          <label className="flex cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-13 hover:bg-ctl-h has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-ring">
            <input type="radio" name={`${id}-safety-choice`} value="allow-all" data-focus-key="safety:allow-all" checked={allowAll}
              aria-labelledby={`${id}-all-t`} aria-describedby={`${id}-all-d`} onChange={() => setAllowAll(true)} className="peer sr-only" />
            <span aria-hidden="true" className="mt-[3px] grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-ring peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-ring" />
            <span className="min-w-0 leading-[1.4]">
              <span id={`${id}-all-t`} className="flex items-center gap-1.5 font-semibold">
                <span className="text-warn"><Icon name="alert" size={14} /></span>
                {t("safety.allow_all")}
              </span>
              <span id={`${id}-all-d`} className="block text-xs text-muted">{t("safety.allow_all_desc")}</span>
            </span>
          </label>
        </div>
        {allowAll && (
          <>
            <div aria-hidden="true" className="mx-1 my-1 border-t border-line" />
            <p data-ask-none className={NOTE}>{t("safety.ask_none")}</p>
          </>
        )}
        {/* Only where the host said its chela can ask: a capability that is not there is never shown. */}
        {askAvailable === true && !allowAll && (
          <>
            <div aria-hidden="true" className="mx-1 my-1 border-t border-line" />
            <div className="flex items-start gap-2.5 px-2.5 py-2">
              <span className="flex min-w-0 flex-1 flex-col leading-[1.4]">
                <label htmlFor={`${id}-ask`} className="cursor-pointer text-13 font-semibold">{t("safety.ask")}</label>
                <span id={`${id}-ask-d`} className="text-xs text-muted">{t(preset === "read-only" ? "safety.ask_read" : "safety.ask_edit")}</span>
              </span>
              <Switch id={`${id}-ask`} size="sm" className="-my-1.5 shrink-0" data-focus-key="ask" aria-describedby={`${id}-ask-d`} checked={ask === true}
                onChange={(next) => { setAsk(next); preferences?.change({ askCommands: next }); }} />
            </div>
          </>
        )}
      </>
    )}
    {mode === "choose" && (allowAll
      ? <span className={`${NOTE} flex items-center gap-1.5`} data-boundary="all"><span className="text-warn"><Icon name="alert" size={12} /></span>{t("ctx.boundary_all")}</span>
      : <span className={`${NOTE} flex items-center gap-1.5`} data-boundary><Icon name="shield" size={12} />{t(preset === "read-only" ? "ctx.never_outside_read_only" : "ctx.never_outside")}</span>)}
    </>
  ) : null;
  return (
    <>
      <span className={CHIP_GROUP} data-chips="home">
        <button type="button" data-chip="folder" aria-haspopup="dialog" aria-expanded={open && anchor?.dataset.chip === "folder"}
          aria-disabled={disabled || undefined} onClick={disabled ? undefined : toggle}
          title={folder !== null && !spoofable(folder) ? folder : undefined} aria-describedby={describedBy}
          aria-label={`${t("ctx.folder_label")}: ${folder === null || folder === "" ? t("ctx.choose_short") : spoofable(folder) ? t("ctx.folder_unshown") : folder}`}
          className={CHIP_BUTTON}>
          <Icon name="folder" size={14} />
          <span className="min-w-0 truncate"><bdi dir="ltr">{folderName}</bdi></span>
          <Caret />
        </button>
        {mode === "choose" && (
          <>
            <span aria-hidden="true" className="text-xs text-dim">·</span>
            <button ref={safetyChip} type="button" data-chip="safety" aria-haspopup="dialog" aria-expanded={open && anchor?.dataset.chip === "safety"}
              aria-disabled={disabled || undefined} onClick={disabled ? undefined : toggle}
              aria-label={`${t("ctx.safety_label")}: ${level}`} className={CHIP_BUTTON}>
              <span className={allowAll ? "text-warn" : undefined}><Icon name={allowAll ? "alert" : "shield"} size={14} /></span>
              <span className={`min-w-0 truncate ${allowAll ? "text-warn" : ""}`}>{level}</span>
              <Caret />
            </button>
          </>
        )}
      </span>
      {open && (
        <PopoverPanel anchor={anchor} label={t("ctx.folder_label")} onClose={() => setAnchor(null)} width={columns ? 640 : 340} className="min-h-0">
          {columns ? (
            <div data-popover-columns="2" className="grid min-h-0 grid-cols-2 grid-rows-[minmax(0,1fr)]">
              <ScrollFade className="gap-px pe-1">{folderSection}</ScrollFade>
              <ScrollFade className="gap-px border-s border-line-subtle ps-1">{safetySection}</ScrollFade>
            </div>
          ) : (
            <ScrollFade data-popover-columns="1" className="gap-px">{folderSection}{safetySection}</ScrollFade>
          )}
        </PopoverPanel>
      )}
    </>
  );
}

/**
 * A running task's folder and Safety. Where the bridge says the level can change (#559), the Safety menu changes it.
 * Otherwise (a bot's chat, a chela with no way back into its conversation, a stopped or disconnected task) both are shown
 * locked, and the popover offers a new task.
 */
export function TaskContextChip(): ReactNode {
  const folder = useOwner((s) => s.taskInfo?.folder ?? null);
  const safety = useOwner((s) => (s.safety?.changeable && s.connection === "open" && s.stopped === null ? s.safety : null));
  const actions = useSafetyActions();
  return folder !== null && safety !== null && actions !== null ? <TaskSafetyMenu folder={folder} safety={safety} /> : <LockedContextChip />;
}

function LockedContextChip(): ReactNode {
  const { t } = useTranslation();
  const info = useOwner((s) => s.taskInfo);
  const { newTask } = useSection();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  if (!info) return null;
  const folder = info.folder;
  // A name that could spoof (rule #21) shows a fixed label, never the text.
  const hidden = spoofable(folder);
  const level = info.sandbox === null ? null : t(`safety.short.${info.sandbox}`);
  const reasonId = `${id}-reason`;
  const unavailable = newTask === null ? t("tabs.soon") : newTask.reason;
  return (
    <>
      <span className={CHIP_GROUP} data-chips="task">
        <button type="button" aria-haspopup="dialog" aria-expanded={anchor !== null}
          onClick={(event) => { const next = event.currentTarget; setAnchor((now) => (now === next ? null : next)); }}
          title={hidden ? undefined : folder} data-unshown={hidden || undefined} className={CHIP_BUTTON.replace("max-w-[190px]", "max-w-[320px]")}>
          <Icon name="folder" size={14} />
          <span className="min-w-0 truncate">{hidden ? t("ctx.folder_unshown") : <bdi dir="ltr">{basename(folder)}</bdi>}</span>
          {level !== null && <span aria-hidden="true" className="text-xs text-dim">·</span>}
          {level !== null && " "}
          {level !== null && (
            <>
              {info.sandbox === "allow-all" ? (
                <span data-allow-all className="flex shrink-0 items-center gap-1.5 text-warn"><Icon name="alert" size={14} />{level}</span>
              ) : (
                <>
                  <Icon name="shield" size={14} />
                  <span className={`min-w-0 truncate ${info.sandbox === "danger-full-access" ? "text-warn" : ""}`}>{level}</span>
                </>
              )}
            </>
          )}
          <span aria-hidden="true" className="text-dim"><Icon name="lock" size={12} /></span>
          {/* The name starts with the visible words (WCAG 2.5.3), then says it is locked. */}
          <span className="sr-only">{`, ${t("ctx.locked_chip")}`}</span>
        </button>
      </span>
      {anchor !== null && (
        <PopoverPanel anchor={anchor} label={t("ctx.locked_chip")} onClose={() => setAnchor(null)} width={340}>
          <span className={HEADING}>{t("ctx.folder_label")}</span>
          <span className="flex items-center gap-2 px-2.5 py-1.5 text-13" title={hidden ? undefined : folder}>
            <span className="text-accent-t"><Icon name="folder" size={16} /></span>
            {hidden ? (
              <span className="min-w-0 leading-[1.35]">{t("ctx.folder_unshown")}</span>
            ) : (
              <span className="min-w-0 leading-[1.35]">
                <span className="block truncate">{basename(folder)}</span>
                <span className="block truncate font-mono text-xs text-muted"><bdi dir="ltr">{midTrunc(folder)}</bdi></span>
              </span>
            )}
          </span>
          {level !== null && <span className={`${HEADING} pt-1`}>{t("ctx.safety_label")}</span>}
          {level !== null && <span className="px-2.5 py-1 text-13">{info.sandbox === "allow-all" ? <AllowAllChip /> : level}</span>}
          {info.sandbox === "allow-all" && (
            <span data-ask-none className="px-2.5 py-1 text-xs text-muted">{t("safety.ask_none")} {t("ctx.boundary_all")}</span>
          )}
          {info.askCommands && (
            <span data-ask-locked className="flex flex-col px-2.5 py-1 leading-[1.4]">
              <span className="text-13 font-semibold">{t("safety.ask_on")}</span>
              <span className="text-xs text-muted">{t(info.sandbox === "read-only" ? "safety.ask_read" : "safety.ask_edit")}</span>
            </span>
          )}
          <p className={NOTE}>{t("ctx.locked")}</p>
          <button type="button" aria-disabled={unavailable !== null || undefined} aria-describedby={unavailable !== null ? reasonId : undefined}
            className={`${OPTION} ${unavailable !== null ? "cursor-not-allowed text-dim" : ""}`}
            onClick={() => {
              if (unavailable !== null) return;
              setAnchor(null);
              newTask?.open();
            }}>
            <Icon name="plus" size={16} />
            {t("ctx.new_elsewhere")}
          </button>
          {unavailable !== null && <p id={reasonId} className={NOTE}>{unavailable}</p>}
          {info.confined && info.sandbox !== null && info.sandbox !== "danger-full-access" && info.sandbox !== "allow-all" && (
            <span data-boundary className={`${NOTE} flex items-center gap-1.5`}><Icon name="shield" size={12} />{t(info.sandbox === "read-only" ? "ctx.never_outside_read_only" : "ctx.never_outside")}</span>
          )}
        </PopoverPanel>
      )}
    </>
  );
}
