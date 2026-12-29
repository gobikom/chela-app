import { useId, useState, type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { useFirstSafety, useQueue, useQueueState, useThenSafety } from "../chat/QueuePanel";
import { messagesWaiting } from "../bridge/queue";
import { useTranslation } from "react-i18next";
import { spoofable } from "../bridge/management";
import { useOwner } from "../bridge/owner";
import { useSafetyActions, type SafetyActions } from "../chat/SafetyChange";
import type { SafetyState } from "../bridge/store";
import type { SafetyLevel, SandboxPreset } from "../protocol";
import { Badge } from "../ui/Badge";
import { CHIP_DISABLED, FOCUS_INSET } from "../ui/Button";
import { Icon } from "../ui/icons";
import { RadioRow } from "../ui/RadioRow";
import { Switch } from "../ui/Switch";
import { useSection } from "./AppShell";
import { basename } from "./folder";
import { PopoverPanel } from "./PopoverPanel";
import { useAskAvailable, useSafetyChoice } from "./safety";

const CHIP = `inline-flex min-h-8 max-w-[190px] items-center gap-[5px] whitespace-nowrap rounded-md px-2 text-12.5 text-text2 hover:bg-ctl-h hover:text-fg ${CHIP_DISABLED} ${FOCUS_INSET}`;
const NOTE = "m-0 px-2.5 py-1 text-xs text-muted";
const LINE = "mx-1 my-1 border-t border-line";

const LEVELS = [
  { value: "read-only", title: "safety.read_only", desc: "safety.read_only_desc" },
  { value: "workspace-write", title: "safety.workspace_write", desc: "safety.workspace_write_desc" },
  { value: "allow-all", title: "safety.allow_all", desc: "safety.allow_all_desc" },
] as const;

/** Arrows, Home and End move between the levels; only a press (click, Space, Enter) picks one. */
function move(event: KeyboardEvent<HTMLDivElement>) {
  const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const at = items.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  const to = step !== 0 ? (at + step + items.length) % items.length : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
  if (to === null) return;
  event.preventDefault();
  items.forEach((item, i) => { item.tabIndex = i === to ? 0 : -1; });
  items[to]?.focus();
}

/** An open chat whose Safety can be changed (#559): the folder, which is fixed, and the level, which is not. */
export function TaskSafetyMenu({ folder, safety }: { folder: string; safety: SafetyState }): ReactNode {
  const { t } = useTranslation();
  const id = useId();
  const actions = useSafetyActions() as SafetyActions;
  const { newTask } = useSection();
  const { ask: savedAsk } = useSafetyChoice();
  const askAvailable = useAskAvailable();
  const unmet = useOwner((s) => s.taskInfo?.askUnmet === true);
  const confined = useOwner((s) => s.taskInfo?.confined === true);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const { level } = safety;
  // A level waiting in the message queue is shown and taken back like one waiting in the bridge: the latest pick, or
  // the one made before the waiting messages when that is all there is.
  const first = useFirstSafety();
  const then = useThenSafety();
  // A refused one no longer waits: it can be picked again, and the badge says what its row says.
  const shown = then && !then.failed ? then : first && !first.failed ? first : null;
  const queued = shown?.level ?? null;
  const refused = first?.failed ? first.level : then?.failed ? then.level : null;
  const pending = queued ?? safety.pending;
  const inLine = useQueueState((q) => messagesWaiting(q.items) > 0);
  const handed = useQueueState((q) => q.applying !== null && (q.applying.id === first?.id || q.applying.id === then?.id));
  // The bridge waiting on a command speaks for the choice it holds, not for one that still waits in the line.
  const onCommand = safety.on_command && (!queued || handed);
  // Where a waiting choice stands, said as it is: before the waiting messages, after them, or both.
  const order = shown && shown === then ? (first && !first.failed ? "split" : "after") : shown && inLine ? "before" : null;
  const waitsTag = onCommand ? "safety.change.pending_tag_command" : !queued ? "safety.change.pending_tag" : order === "before" ? "queue.before_waiting" : order === "split" ? "queue.split_tag" : order === "after" ? "queue.after_waiting" : "safety.change.pending_tag";
  const queue = useQueue();
  const askWish = useQueueState((q) => q.askWish);
  // A choice that only waits here is taken out of the line; asking for the level in use again would, at Allow all, ask to
  // confirm it.
  const cancel = () => {
    for (const row of [first, then]) if (row) queue.remove(row.id);
    if ((!first && !then) || safety.pending) actions.send({ type: "cancel_safety" });
    else if (safety.failed) actions.send({ type: "dismiss_safety" });
  };
  // Opened from the Safety chip: the focus starts on the level in use. The panel's own first focus runs before this.
  const levels = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (anchor?.dataset.chip === "safety") levels.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]')?.focus();
  }, [anchor]);
  const hidden = spoofable(folder);
  const folderName = hidden ? t("ctx.folder_unshown") : basename(folder);
  const all = level.sandbox === "allow-all";
  const short = t(`safety.short.${level.sandbox}`);
  const toggle = (event: { currentTarget: HTMLElement }) => { const next = event.currentTarget; setAnchor((now) => (now === next ? null : next)); };
  const close = () => { anchor?.focus(); setAnchor(null); };

  const pick = (sandbox: SandboxPreset) => {
    const opener = anchor;
    close();
    // What already waits is not asked for again; the level in use, with something waiting, cancels it.
    if (sandbox === pending?.sandbox) return;
    if (sandbox === level.sandbox) {
      if (pending || refused) cancel();
      return;
    }
    // Coming from "Allow all", which never asks, this chat goes back to what it did about asking before; the
    // choice for new tasks speaks only for a chat that started there. A wish this task could not meet, or one
    // chela cannot meet now, is still sent: the change is then refused and says why, and is never made with
    // commands running unasked.
    const ask = sandbox === "allow-all" ? false
      : pending && pending.sandbox !== "allow-all" ? pending.ask
      : all || pending?.sandbox === "allow-all" ? askWish ?? safety.ask_before ?? savedAsk === true
      : unmet || level.ask;
    actions.request({ sandbox, ask }, opener);
  };

  // The switch shows what runs now; with a change of it waiting, a second press takes that back.
  const target = pending ?? level;
  const askWaits = pending !== null && pending.sandbox !== "allow-all" && pending.ask !== level.ask;
  const flipAsk = () => {
    const next: SafetyLevel = { sandbox: target.sandbox, ask: !target.ask };
    if (next.sandbox === level.sandbox && next.ask === level.ask) cancel();
    else actions.request(next, anchor);
  };

  return (
    <>
      <span className="inline-flex max-w-full items-center rounded-md border border-line-subtle bg-bg" data-chips="task">
        <button type="button" data-chip="folder" aria-haspopup="dialog" aria-expanded={anchor?.dataset.chip === "folder"} onClick={toggle}
          title={hidden ? undefined : folder} data-unshown={hidden || undefined} aria-label={`${t("ctx.folder_label")}: ${folderName}`} className={CHIP}>
          <Icon name="folder" size={14} />
          <span className="min-w-0 truncate"><bdi dir="ltr">{folderName}</bdi></span>
          <span aria-hidden="true" className="text-dim"><Icon name="lock" size={12} /></span>
        </button>
        <span aria-hidden="true" className="text-xs text-dim">·</span>
        <button type="button" data-chip="safety" aria-haspopup="dialog" aria-expanded={anchor?.dataset.chip === "safety"} onClick={toggle}
          aria-label={`${t("ctx.safety_label")}: ${short}`} className={CHIP}>
          <span data-allow-all={all || undefined} className={`flex min-w-0 items-center gap-[5px] ${all || level.sandbox === "danger-full-access" ? "text-warn" : ""}`}>
            <Icon name={all ? "alert" : "shield"} size={14} />
            <span className="min-w-0 truncate">{short}</span>
          </span>
          <span aria-hidden="true" className="text-icon-10 text-dim">▾</span>
        </button>
      </span>
      {anchor !== null && (
        <PopoverPanel anchor={anchor} label={t("ctx.safety_label")} onClose={() => setAnchor(null)} width={340}>
          <span id={`${id}-t`} className="px-2.5 pt-1.5 text-11.5 font-bold uppercase tracking-[.04em] text-muted">{t("ctx.safety_label")}</span>
          <div ref={levels} role="radiogroup" aria-labelledby={`${id}-t`} className="flex flex-col gap-px" onKeyDown={move}>
            {LEVELS.map((row, index) => {
              const checked = row.value === level.sandbox;
              const stop = LEVELS.some((other) => other.value === level.sandbox) ? checked : index === 0;
              const waits = pending?.sandbox === row.value && !checked;
              return (
                <div key={row.value} role="presentation">
                  {row.value === "allow-all" && <div aria-hidden="true" className={LINE} />}
                  <RadioRow wrap checked={checked} tabIndex={stop ? 0 : -1} data-level={row.value} onClick={() => pick(row.value)}
                    aria-describedby={`${id}-${row.value}`}
                    icon={row.value === "allow-all" && <span aria-hidden="true" className="text-warn"><Icon name="alert" size={14} /></span>}
                    name={t(row.title)} note={<span id={`${id}-${row.value}`}>{t(row.desc)}</span>}
                    tag={waits ? <Badge>{t(waitsTag)}</Badge>
                      : refused?.sandbox === row.value && !checked ? <Badge tone="warn">{t("queue.change_failed")}</Badge>
                      : row.value === "workspace-write" ? <Badge tone="accent">{t("safety.recommended")}</Badge> : null} />
                </div>
              );
            })}
          </div>
          {askAvailable === true && target.sandbox !== "allow-all" && (
            <>
              <div aria-hidden="true" className={LINE} />
              <div className="flex items-start gap-2.5 px-2.5 py-2">
                <span className="flex min-w-0 flex-1 flex-col leading-[1.4]">
                  <label htmlFor={`${id}-ask`} className="cursor-pointer text-13 font-semibold">{t("safety.ask")}</label>
                  <span id={`${id}-ask-d`} className="text-xs text-muted">{t(target.sandbox === "read-only" ? "safety.ask_read" : "safety.ask_edit")}</span>
                  {askWaits && <span id={`${id}-ask-w`} className="mt-1"><Badge>{t(waitsTag)}</Badge></span>}
                </span>
                <Switch id={`${id}-ask`} size="sm" className="-my-1.5 shrink-0" aria-describedby={askWaits ? `${id}-ask-d ${id}-ask-w` : `${id}-ask-d`}
                  checked={level.ask} onChange={flipAsk} />
              </div>
            </>
          )}
          {all && <p data-ask-none className={NOTE}>{t("safety.ask_none")} {t("ctx.boundary_all")}</p>}
          <p className={NOTE}>{t("safety.change.note")}</p>
          {inLine && <p className={NOTE}>{t("queue.safety_note")}</p>}
          <div aria-hidden="true" className={LINE} />
          <span className="flex items-start gap-2 px-2.5 py-1 text-13" title={hidden ? undefined : folder}>
            <span className="mt-0.5 text-accent-t"><Icon name="folder" size={16} /></span>
            <span className="min-w-0 leading-[1.35]">
              <span className="block truncate font-semibold"><bdi dir="ltr">{folderName}</bdi></span>
              <span className="block text-xs text-muted">{t("safety.change.folder")}</span>
            </span>
          </span>
          {newTask !== null && newTask.reason === null && (
            <button type="button" className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-start text-13 text-fg hover:bg-ctl-h ${FOCUS_INSET}`}
              onClick={() => { setAnchor(null); newTask.open(); }}>
              <Icon name="plus" size={16} />
              {t("ctx.new_elsewhere")}
            </button>
          )}
          {confined && (level.sandbox === "read-only" || level.sandbox === "workspace-write") && (
            <span data-boundary className={`${NOTE} flex items-center gap-1.5`}><Icon name="shield" size={12} />{t(level.sandbox === "read-only" ? "ctx.never_outside_read_only" : "ctx.never_outside")}</span>
          )}
        </PopoverPanel>
      )}
    </>
  );
}
