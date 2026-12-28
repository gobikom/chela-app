import { createContext, useContext, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import type { Provider } from "../protocol";
import { Badge } from "../ui/Badge";
import { Button, CHIP_DISABLED, FOCUS_INSET } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { PROVIDER_LETTER, ProviderTile } from "../ui/ProviderTile";
import { RadioRow } from "../ui/RadioRow";
import { modelLabel, useModelChoice } from "./model-choice";
import { companyOf, namedProvider, providerFor, switchable } from "./model-switch";
import { PopoverPanel } from "./PopoverPanel";

/** Sends a `set_model` for the open task; provided by the chat, which owns the socket. */
export const SwitchModelContext = createContext<((model: string) => void) | null>(null);

const NOTE = "m-0 px-2.5 py-1 text-xs text-muted";

type Row = { id: string; provider: Provider };

/**
 * A task's model chip when it can be changed: a menu like Home's, where the models this task cannot take are greyed with
 * the reason. Moving to another company asks first. A choice made while a reply runs is applied after it (chela has no
 * cancel: choosing the model in use again undoes it). The chip changes only when chela says the model changed.
 */
export function TaskModelMenu({ model, provider, start }: { model: string; provider: Provider; start: string }) {
  const { t } = useTranslation();
  const { models } = useModelChoice();
  const send = useContext(SwitchModelContext);
  const running = useOwner((s) => s.running);
  const queued = useOwner((s) => s.switching.at(-1) ?? null);
  const helpers = useOwner((s) => s.helpers.length > 0);
  const chip = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<Row | null>(null);
  const id = useId();
  const company = (p: Provider) => (namedProvider(p) ? t(`ai.provider.${p}`) : "");
  // The model in use and the one the task started with stay listed even when the catalog no longer has them.
  const rows: Row[] = [...models];
  for (const own of [start, model]) if (!rows.some((row) => row.id === own)) rows.push({ id: own, provider: providerFor(own) });
  const blocked = rows.some((row) => !switchable(start, row.id));
  const next = queued ?? model;
  const close = () => {
    setOpen(false);
    chip.current?.focus();
  };
  const choose = (row: Row) => {
    if (!switchable(start, row.id)) return;
    close();
    if (row.id === next) return;
    if (row.id !== model && companyOf(row.provider) !== companyOf(provider)) setConfirm(row);
    else send?.(row.id);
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
      <button ref={chip} type="button" data-chip="task-model" aria-haspopup="dialog" aria-expanded={open} title={model}
        aria-label={`${t("model.chip_label")}: ${modelLabel(model)}${namedProvider(provider) ? `, ${company(provider)}` : ""}`}
        onClick={() => setOpen((now) => !now)}
        className={`group inline-flex min-h-8 max-w-[min(100%,max(220px,calc(220px*var(--text-scale))))] items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-12.5 font-semibold text-text2 hover:bg-ctl-h hover:text-fg ${CHIP_DISABLED} ${FOCUS_INSET}`}>
        {provider !== "other" && <ProviderTile letter={PROVIDER_LETTER[provider]} />}
        <span className="min-w-0 truncate">{modelLabel(model)}</span>
        <span aria-hidden="true" className="text-icon-10 text-dim">▾</span>
      </button>
      {open && (
        <PopoverPanel anchor={chip.current} label={t("model.switch_title")} onClose={() => setOpen(false)} width={320}>
          <span id={`${id}-t`} className="px-2.5 pt-1.5 text-11.5 font-bold uppercase tracking-[.04em] text-muted">{t("model.switch_title")}</span>
          <div role="radiogroup" aria-labelledby={`${id}-t`} className="flex flex-col gap-px" onKeyDown={move}>
            {rows.map((row) => {
              const off = !switchable(start, row.id);
              return (
                <RadioRow key={row.id} title={row.id} checked={row.id === model} blocked={off} tabIndex={row.id === model ? 0 : -1}
                  aria-describedby={off ? `${id}-new` : undefined} onClick={() => choose(row)}
                  icon={row.provider !== "other" && <ProviderTile letter={PROVIDER_LETTER[row.provider]} />}
                  name={modelLabel(row.id)} note={company(row.provider)}
                  tag={off ? <Badge tone="inert">{t("model.new_only")}</Badge>
                    : row.id === queued && row.id !== model ? <Badge>{t("model.after_reply")}</Badge>
                      : row.id === model ? <span className="sr-only">{t("model.in_use")}</span> : null} />
              );
            })}
          </div>
          {running ? (
            <>
              <p className={NOTE}>{t("model.after_reply")}</p>
              <p className={NOTE}>{t("model.stop_now")}</p>
            </>
          ) : <p className={NOTE}>{t("model.next_message")}</p>}
          {blocked && <p id={`${id}-new`} className={NOTE}>{t("model.new_only_hint")}</p>}
          {helpers && <p className={NOTE}>{t("model.helpers_stay", { model: modelLabel(start) })}</p>}
        </PopoverPanel>
      )}
      {confirm && (
        <Dialog labelledBy={`${id}-ct`} describedBy={`${id}-cd`} opener={chip.current} onClose={() => setConfirm(null)}>
          <div className="flex flex-col gap-3 p-5" data-model-confirm onKeyDown={(event) => {
            // The Enter that chose the row may still be repeating: it must not confirm.
            if (event.repeat && event.key === "Enter") event.preventDefault();
          }}>
            <h2 id={`${id}-ct`} className="m-0 text-lg font-bold [overflow-wrap:anywhere]">{t("model.confirm_title", { model: modelLabel(confirm.id) })}</h2>
            <div id={`${id}-cd`} className="flex flex-col gap-2 text-13.5">
              <p className="m-0">{t("model.confirm_lead", { company: company(confirm.provider) })}</p>
              <p className="m-0 text-text2">{t("model.confirm_cost")}</p>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" data-autofocus onClick={() => setConfirm(null)}>{t("safety.cancel")}</Button>
              <Button onClick={() => { setConfirm(null); send?.(confirm.id); }}>{t("model.confirm_yes", { model: modelLabel(confirm.id) })}</Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
