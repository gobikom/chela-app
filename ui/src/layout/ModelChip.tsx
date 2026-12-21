import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { modelLabel, useModelChoice } from "./model-choice";
import { PopoverPanel } from "./PopoverPanel";
import { CHIP_DISABLED, FOCUS_INSET } from "../ui/Button";
import { TipButton } from "../ui/Tooltip";
import { usePreferences } from "./preferences";

const CHIP = `group inline-flex min-h-8 max-w-[min(100%,max(220px,calc(220px*var(--text-scale))))] items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-12.5 font-semibold text-text2 hover:bg-ctl-h hover:text-fg ${CHIP_DISABLED} ${FOCUS_INSET}`;
const NOTE = "px-2.5 py-1 text-xs text-muted";

/** One-letter mark of a service, drawn beside the model name (decoration: the service is also named in words). */
function Mark({ letter }: { letter: string }) {
  // Drawn by CSS, not DOM text: the chip's name already says the service, and a visible letter that is not in that name
  // fails WCAG 2.5.3 (Label in Name).
  return <span aria-hidden="true" data-letter={letter} className="grid h-4 w-4 shrink-0 place-items-center rounded-sm bg-accent/[.12] font-mono text-icon-10 font-extrabold text-accent-t group-aria-disabled:bg-transparent group-aria-disabled:text-current after:content-[attr(data-letter)]" />;
}

/**
 * Home's model picker (v6 `03-pop-model`, deviation D4): only the models the bridge really offers (the same catalog
 * as AI services), for the NEW task. The v6 "Greyed until Verified" rule cannot apply (the app cannot check sign-in),
 * so every offered model is selectable and the popover says so honestly. With one model there is nothing to pick:
 * it is shown as a label. With none, nothing is shown.
 */
export function ModelChip({ disabled = false, openRequest = false, onOpened }: {
  disabled?: boolean;
  /** Open the picker once (an error card sent the person here to use another AI service); `onOpened` clears the request. */
  openRequest?: boolean;
  onOpened?: () => void;
}) {
  const { t } = useTranslation();
  const choice = useModelChoice();
  const preferences = usePreferences();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const id = useId();
  const selected = choice.selected;
  // A create is waiting: the choice is frozen, so an open popover must not stay editable.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Closing a popover that holds focus returns it to the chip; a close nobody asked for (a create froze the choice)
  // moves focus only if it was inside the popover.
  const closeToChip = (onlyIfInside = false) => {
    const chip = anchor;
    const inside = (document.activeElement && document.querySelector('[role="dialog"]')?.contains(document.activeElement)) === true;
    setAnchor(null);
    if (chip && (!onlyIfInside || inside)) setTimeout(() => { if (alive.current) chip.focus(); }, 0);
  };
  useEffect(() => { if (disabled) closeToChip(true); }, [disabled]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!openRequest) return;
    // Busy (a create is waiting): keep the request until the picker can open, and keep focus on the chip meanwhile.
    if (disabled && chip.current) { chip.current.focus(); return; }
    if (chip.current) setAnchor(chip.current);
    onOpened?.();
  }, [openRequest, disabled]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!choice.managed || selected === null) return null;
  const name = modelLabel(selected.id);
  const service = t(`ai.provider.${selected.provider}`);
  if (!choice.canChoose) {
    return (
      <span data-chip="model" title={selected.id} className="inline-flex min-h-8 items-center gap-1.5 px-2.5 text-12.5 text-text2">
        <Mark letter={service.charAt(0)} />
        <span className="sr-only">{`${t("model.chip_label")}: `}</span>
        <span className="truncate">{name}</span>
      </span>
    );
  }
  return (
    <>
      <button ref={chip} type="button" data-chip="model" aria-haspopup="dialog" aria-expanded={anchor !== null}
        aria-disabled={disabled || undefined} title={selected.id}
        aria-label={`${t("model.chip_label")}: ${name}, ${service}`}
        onClick={disabled ? undefined : (event) => { const next = event.currentTarget; setAnchor((now) => (now === next ? null : next)); }}
        className={CHIP}>
        <Mark letter={service.charAt(0)} />
        <span className="min-w-0 truncate">{name}</span>
        <span aria-hidden="true" className="text-icon-10 text-dim">▾</span>
      </button>
      {anchor !== null && (
        <PopoverPanel anchor={anchor} label={t("model.for_new")} onClose={() => setAnchor(null)} width={320}>
          <span id={`${id}-t`} className="px-2.5 pt-1.5 text-11.5 font-bold uppercase tracking-[.04em] text-muted">{t("model.for_new")}</span>
          <div role="radiogroup" aria-labelledby={`${id}-t`} className="flex flex-col gap-px">
            {choice.models.map((model) => (
              <label key={model.id} title={model.id}
                className="flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-13 hover:bg-ctl-h has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-ring">
                <input type="radio" name={`${id}-model`} value={model.id} checked={model.id === selected.id}
                  aria-labelledby={`${id}-${model.id}-n`}
                  onChange={() => { choice.select(model.id); preferences?.change({ model: model.id }); closeToChip(); }}
                  className="peer sr-only" />
                <span aria-hidden="true" className="grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-ring peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-ring" />
                <span id={`${id}-${model.id}-n`} className="min-w-0 leading-[1.35]">
                  <span className="block truncate font-semibold">{modelLabel(model.id)}</span>
                  <span className="block truncate text-xs text-muted">{t(`ai.provider.${model.provider}`)}</span>
                </span>
              </label>
            ))}
          </div>
          <p className={NOTE}>{t("ai.cant_check")}</p>
        </PopoverPanel>
      )}
    </>
  );
}

/**
 * A running task's model (v6 P0-2, deviation D4): a disabled picker with its reason, the same pattern as the rest of the
 * app (focusable, `aria-disabled`, reason shown on hover and focus and described). The full id is in the title.
 */
export function TaskModelLabel() {
  const { t } = useTranslation();
  const info = useOwner((s) => s.taskInfo);
  if (!info || info.model === null) return null;
  const service = info.provider === "other" ? null : t(`ai.provider.${info.provider}`);
  return (
    <TipButton data-chip="task-model" title={info.model} reason={t("model.fixed")} side="above-start"
      className={`group inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-12.5 text-text2 ${CHIP_DISABLED} ${FOCUS_INSET}`}>
      {service !== null && <Mark letter={service.charAt(0)} />}
      <span className="sr-only">{`${t("model.chip_label")}: `}</span>
      <span className="truncate">{modelLabel(info.model)}</span>
    </TipButton>
  );
}
