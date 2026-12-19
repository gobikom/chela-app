import { useId, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { BOT_PRESET_EMOJI, BOT_PRESET_IDS, presetDraft } from "../bots/presets";
import { Icon } from "../ui/icons";
import type { BotPresetDraft } from "./BotForm";
import { tabStops } from "./folder";
import { isTypingIme } from "./shortcuts";

const BUTTON = "min-h-[36px] rounded-lg border border-control bg-ctl px-3.5 text-13 font-semibold text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const CARD = "flex h-full w-full flex-col items-start gap-1 rounded-xl border border-card-line bg-ctl p-3 text-start hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

/**
 * Step 1 of "New bot" (#356 PR-2): a gallery of ready-made starts. Picking one only hands its fixed text to the form
 * (`onPick`); nothing is saved or sent here. `null` means "Start blank".
 */
export function BotPresetPicker({ onPick, onCancel, blocked = null }: { onPick: (draft: BotPresetDraft | null) => void; onCancel: () => void; blocked?: string | null }) {
  const { t } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);

  // Like the form: everything behind is inert while open, and focus starts on the first card.
  useLayoutEffect(() => {
    const marked: Element[] = [];
    for (const sibling of document.body.children) {
      if (sibling !== root.current && !sibling.hasAttribute("inert")) {
        sibling.setAttribute("inert", "");
        marked.push(sibling);
      }
    }
    dialog.current?.querySelector<HTMLElement>("[data-preset]")?.focus();
    return () => marked.forEach((el) => el.removeAttribute("inert"));
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isTypingIme(event.nativeEvent)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === "Tab" && dialog.current) {
      const stops = tabStops(dialog.current);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }

  return createPortal(
    <div ref={root} className="fixed inset-0 z-[75] flex items-start justify-center bg-black/45 px-4 pt-10">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-sub`} data-bot-presets onKeyDown={onKeyDown}
        className="max-h-[calc(100vh-70px)] w-full max-w-[720px] overflow-auto rounded-2xl border border-line2 bg-raised text-fg shadow-[0_30px_80px_rgba(0,0,0,.65)]">
        <div className="flex items-center justify-between gap-4 border-b border-line px-4 py-3">
          <h2 id={`${id}-title`} className="text-lg font-semibold">{t("bots.preset_title")}</h2>
          <button type="button" aria-label={t("shortcuts.close")} onClick={onCancel}
            className="grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-ctl hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
            <Icon name="x" />
          </button>
        </div>
        <div className="flex flex-col gap-3.5 px-4 py-4">
          <p id={`${id}-sub`} className="m-0 text-13 text-text2">{t("bots.preset_subtitle")}</p>
          {blocked !== null && <p role="status" className="m-0 text-13 text-warn" data-bot-blocked>{t(blocked)}</p>}
          <ul role="list" aria-label={t("bots.preset_group")} className="m-0 grid list-none grid-cols-1 gap-2.5 p-0 min-[420px]:grid-cols-2 min-[640px]:grid-cols-3">
            {BOT_PRESET_IDS.map((preset) => (
              <li key={preset} className="flex">
                <button type="button" data-preset={preset} onClick={() => onPick(presetDraft(preset, t))} className={CARD}
                  aria-labelledby={`${id}-${preset}-t`} aria-describedby={`${id}-${preset}-d ${id}-${preset}-e`}>
                  <span aria-hidden="true" className="text-2xl leading-none">{BOT_PRESET_EMOJI[preset]}</span>
                  <span id={`${id}-${preset}-t`} className="text-14 font-semibold text-fg">{t(`bots.preset.${preset}.title`)}</span>
                  <span id={`${id}-${preset}-d`} className="text-13 text-text2">{t(`bots.preset.${preset}.desc`)}</span>
                  <span id={`${id}-${preset}-e`} className="text-13 text-accent">{t(`bots.preset.${preset}.example`)}</span>
                </button>
              </li>
            ))}
            <li className="flex">
              <button type="button" data-preset="blank" onClick={() => onPick(null)} className={CARD}
                aria-labelledby={`${id}-blank-t`} aria-describedby={`${id}-blank-d`}>
                <span aria-hidden="true" className="grid size-6 place-items-center text-muted"><Icon name="plus" size={20} /></span>
                <span id={`${id}-blank-t`} className="text-14 font-semibold text-fg">{t("bots.preset.blank.title")}</span>
                <span id={`${id}-blank-d`} className="text-13 text-text2">{t("bots.preset.blank.desc")}</span>
              </button>
            </li>
          </ul>
          <div className="flex justify-end">
            <button type="button" onClick={onCancel} className={BUTTON}>{t("bots.cancel")}</button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
