import { createContext, useCallback, useContext, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { messagesWaiting } from "../bridge/queue";
import { useQueuedModel, useQueueState } from "../chat/QueuePanel";
import type { Provider } from "../protocol";
import { Badge } from "../ui/Badge";
import { Button, CHIP_DISABLED, FOCUS_INSET } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { PROVIDER_LETTER, ProviderTile } from "../ui/ProviderTile";
import { RadioRow } from "../ui/RadioRow";
import { modelLabel, useModelChoice } from "./model-choice";
import { companyOf, namedProvider, providerFor, switchable } from "./model-switch";
import { PopoverPanel } from "./PopoverPanel";

/**
 * Changes the open task's model: the one way to it, for the menu and for the buttons of a notice. A model of another
 * company is sent only after the person agrees; `opener` is the control focus returns to.
 */
export const SwitchModelContext = createContext<((model: string, opener: HTMLElement | null) => void) | null>(null);
export const CompactContext = createContext<{ /** Why it cannot be done now. */ blocked: string | null; start: () => boolean } | null>(null);

const NOTE = "m-0 px-2.5 py-1 text-xs text-muted";
const TITLE = "px-2.5 pt-1.5 text-11.5 font-bold uppercase tracking-[.04em] text-muted";

function TaskUsage() {
  const { t, i18n } = useTranslation();
  const usage = useOwner((s) => s.usage);
  if (!usage) return null;
  const numbers = new Intl.NumberFormat(i18n.resolvedLanguage);
  return (
    <section className="mt-1 border-t border-row-line">
      <h2 className={`m-0 ${TITLE}`}>{t("model.usage_title")}</h2>
      {usage.continued && <p className={NOTE}>{t("model.usage_continued")}</p>}
      <dl className="m-0 space-y-1 px-2.5 py-1 text-xs text-text2">
        <div className="grid grid-cols-2 gap-2 [overflow-wrap:anywhere]">
          <dt>{t("model.usage_read")}</dt><dd className="m-0 text-right tabular-nums">{numbers.format(usage.read)}</dd>
        </div>
        <div className="grid grid-cols-2 gap-2 [overflow-wrap:anywhere]">
          <dt>{t("model.usage_written")}</dt><dd className="m-0 text-right tabular-nums">{numbers.format(usage.written)}</dd>
        </div>
      </dl>
      <p className={NOTE}>{t("model.usage_unit")}</p>
      {usage.missing && <p className={NOTE}>{t("model.usage_missing")}</p>}
      {usage.helpers && <p className={NOTE}>{t("model.usage_helpers")}</p>}
    </section>
  );
}

type Row = { id: string; provider: Provider; pictures?: boolean };

/** Provides `SwitchModelContext`. `send` writes the `set_model`; it is not given to anything else. */
export function SwitchModelProvider({ send, children }: { send: (model: string) => void; children: ReactNode }) {
  const { t } = useTranslation();
  const current = useOwner((s) => s.taskInfo?.model ?? null);
  const provider = useOwner((s) => s.taskInfo?.provider ?? "other");
  const [confirm, setConfirm] = useState<{ model: string; opener: HTMLElement | null } | null>(null);
  const id = useId();
  const chipBack = () => setTimeout(() => {
    // The notice whose button asked for it is gone once it is sent: focus goes to the model chip, not to the page.
    // Every open task stays mounted, so the chip is the one on screen, not the first.
    if (document.activeElement !== document.body) return;
    [...document.querySelectorAll<HTMLElement>('[data-chip="task-model"]')].find((chip) => !chip.closest("[hidden]"))?.focus();
  }, 0);
  const commit = useCallback((model: string) => { send(model); chipBack(); }, [send]);
  const choose = useCallback((model: string, opener: HTMLElement | null) => {
    if (model !== current && companyOf(providerFor(model)) !== companyOf(provider)) setConfirm({ model, opener });
    else commit(model);
  }, [current, provider, commit]);
  const target = confirm === null ? "other" : providerFor(confirm.model);
  return (
    <SwitchModelContext.Provider value={choose}>
      {children}
      {confirm && (
        <Dialog labelledBy={`${id}-ct`} describedBy={`${id}-cd`} opener={confirm.opener} onClose={() => setConfirm(null)}>
          <div className="flex flex-col gap-3 p-5" data-model-confirm onKeyDown={(event) => {
            // The Enter that asked may still be repeating: it must not confirm.
            if (event.repeat && event.key === "Enter") event.preventDefault();
          }}>
            <h2 id={`${id}-ct`} className="m-0 text-lg font-bold [overflow-wrap:anywhere]">{t("model.confirm_title", { model: modelLabel(confirm.model) })}</h2>
            <div id={`${id}-cd`} className="flex flex-col gap-2 text-13.5">
              <p className="m-0">{t("model.confirm_lead", { company: namedProvider(target) ? t(`ai.provider.${target}`) : "" })}</p>
              <p className="m-0 text-text2">{t("model.confirm_cost")}</p>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" data-autofocus onClick={() => setConfirm(null)}>{t("safety.cancel")}</Button>
              <Button onClick={() => { setConfirm(null); commit(confirm.model); }}>{t("model.confirm_yes", { model: modelLabel(confirm.model) })}</Button>
            </div>
          </div>
        </Dialog>
      )}
    </SwitchModelContext.Provider>
  );
}

/**
 * A task's model chip when it can be changed: a menu like Home's, where the models this task cannot take are greyed with
 * the reason. A choice made while a reply runs is applied after it (chela has no
 * cancel: choosing the model in use again undoes it). The chip changes only when chela says the model changed.
 */
export function TaskModelMenu({ model, provider, start, lockedReason }: { model: string | null; provider: Provider; start: string | null; lockedReason?: string }) {
  const { t } = useTranslation();
  const { models } = useModelChoice();
  const send = useContext(SwitchModelContext);
  const compact = useContext(CompactContext);
  const running = useOwner((s) => s.running);
  const sent = useOwner((s) => s.switching.at(-1)?.model ?? null);
  // A model waiting in the message queue counts like one already sent to chela.
  const lined = useQueuedModel();
  const queued = lined ?? sent;
  const inLine = useQueueState((q) => messagesWaiting(q.items) > 0);
  const helpers = useOwner((s) => s.helpers.length > 0);
  const activePictures = useOwner((s) => s.taskInfo?.pictures);
  const chip = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const company = (p: Provider) => (namedProvider(p) ? t(`ai.provider.${p}`) : "");
  // The model in use and the one the task started with stay listed even when the catalog no longer has them.
  const rows: Row[] = [...models];
  for (const own of [start, model]) if (own !== null && !rows.some((row) => row.id === own)) rows.push({ id: own, provider: providerFor(own) });
  const blocked = start !== null && rows.some((row) => row.id !== model && !switchable(start, row.id));
  const label = model === null ? t("model.chip_label") : modelLabel(model);
  const next = queued ?? model;
  const close = () => {
    setOpen(false);
    chip.current?.focus();
  };
  const choose = (row: Row) => {
    if (lockedReason || start === null || (row.id !== model && !switchable(start, row.id))) return;
    close();
    // `next` is the model in use or what is queued: choosing the model in use with something queued sends the undo.
    if (row.id !== next) send?.(row.id, chip.current);
  };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const to = step !== 0 ? (at + step + items.length) % items.length : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    items.forEach((item, i) => { item.tabIndex = i === to ? 0 : -1; });
    items[to]?.focus();
  };
  return (
    <>
      <button ref={chip} type="button" data-chip="task-model" aria-haspopup="dialog" aria-expanded={open} title={model ?? undefined}
        aria-label={model === null ? label : `${t("model.chip_label")}: ${label}${namedProvider(provider) ? `, ${company(provider)}` : ""}`}
        onClick={() => setOpen((now) => !now)}
        className={`group inline-flex min-h-8 max-w-[min(100%,max(220px,calc(220px*var(--text-scale))))] items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-12.5 font-semibold text-text2 hover:bg-ctl-h hover:text-fg ${CHIP_DISABLED} ${FOCUS_INSET}`}>
        {provider !== "other" && <ProviderTile letter={PROVIDER_LETTER[provider]} />}
        <span className="min-w-0 truncate">{label}</span>
        <span aria-hidden="true" className="text-icon-10 text-dim">▾</span>
      </button>
      {open && (
        <PopoverPanel anchor={chip.current} label={t("model.switch_title")} onClose={() => setOpen(false)} width={320}>
          {rows.length > 0 && <><span id={`${id}-t`} className={TITLE}>{t("model.switch_title")}</span>
          <div role="radiogroup" aria-labelledby={`${id}-t`} className="flex flex-col gap-px" onKeyDown={move}>
            {rows.map((row) => {
              const off = !!lockedReason || start === null || (row.id !== model && !switchable(start, row.id));
              return (
                <RadioRow key={row.id} title={row.id} checked={row.id === model} blocked={off} tabIndex={row.id === (model ?? rows[0]?.id) ? 0 : -1}
                  aria-describedby={off ? `${id}-new` : undefined} onClick={() => choose(row)}
                  icon={row.provider !== "other" && <ProviderTile letter={PROVIDER_LETTER[row.provider]} />}
                  name={modelLabel(row.id)} note={[company(row.provider), (row.id === model ? activePictures ?? row.pictures : row.pictures) === true ? t("model.sees_pictures") : ""].filter(Boolean).join(" · ")}
                  tag={off && !lockedReason ? <Badge tone="inert">{t("model.new_only")}</Badge>
                    : row.id === queued && row.id !== model ? <Badge>{t(inLine ? "queue.after_waiting" : "model.after_reply")}</Badge>
                      : row.id === model ? <span className="sr-only">{t("model.in_use")}</span> : null} />
              );
            })}
          </div></>}
          {lockedReason ? <p id={`${id}-new`} className={NOTE}>{lockedReason}</p> : (
            <>
              {inLine ? <p className={NOTE}>{t("queue.change_note")}</p> : running ? (
                <>
                  <p className={NOTE}>{t("model.after_reply")}</p>
                  <p className={NOTE}>{t("model.stop_now")}</p>
                </>
              ) : <p className={NOTE}>{t("model.next_message")}</p>}
              {blocked && <p id={`${id}-new`} className={NOTE}>{t("model.new_only_hint")}</p>}
            </>
          )}
          {helpers && start !== null && <p className={NOTE}>{t("model.helpers_stay", { model: modelLabel(start) })}</p>}
          <TaskUsage />
          {compact && (
            <section className="mt-1 border-t border-row-line">
              <h2 className="m-0 px-2.5 pt-1.5 text-13 font-semibold text-fg">{t("model.compact_title")}</h2>
              <p className={NOTE}>{t("model.compact_body")}</p>
              <p className={NOTE}>{t("model.compact_cost")}</p>
              <Button variant="secondary" size="sm" className="mx-2.5 my-1"
                aria-disabled={compact.blocked !== null || undefined} aria-describedby={compact.blocked ? `${id}-compact` : undefined}
                onClick={compact.blocked ? undefined : () => { close(); compact.start(); }}>
                {t("model.compact_button")}
              </Button>
              {compact.blocked && <p id={`${id}-compact`} className={NOTE}>{compact.blocked}</p>}
            </section>
          )}
        </PopoverPanel>
      )}
    </>
  );
}
