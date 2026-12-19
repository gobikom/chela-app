import { useEffect, useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { TipButton } from "../ui/Tooltip";
import { useSection } from "./AppShell";
import { ContextChips } from "./FolderChip";
import { ModelChip } from "./ModelChip";

/** The box both composers sit in (v6 `.box`): the Home one here, the task one in Chat. */
export const COMPOSER_BOX =
  "flex shrink-0 flex-col gap-1 rounded-2xl border border-line2 bg-ctl p-2 focus-within:border-accent/45 focus-within:outline focus-within:outline-2 focus-within:outline-accent";
export const COMPOSER_INPUT =
  "block w-full resize-none overflow-y-auto bg-transparent px-2 py-1.5 text-14.5 placeholder:text-muted focus:outline-none focus-visible:outline-none forced-colors:focus:[outline-style:none]";

/** The round Send button (v6 `.send`, 34px). A refused send stays focusable and says why. */
export function SendGlyph() {
  return (
    <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" /></svg>
  );
}

/**
 * "/ Skills" (v6 P0-2): the way to the Skills page. It lists no skill names (chela does not report them) and starts
 * no skill; typing "/" in the message is just text.
 */
export function SkillsChip() {
  const { t } = useTranslation();
  const { show } = useSection();
  return (
    <TipButton label={t("home.skills_hint")} side="above-start" data-chip="skills" onActivate={() => show("skills", { focusHeading: true })}
      className="inline-flex min-h-[30px] items-center gap-1 whitespace-nowrap rounded-[9px] px-2.5 text-12.5 font-semibold text-text2 hover:bg-ctl-h hover:text-fg">
      <span aria-hidden="true" className="font-mono text-accent-t">/</span>
      {t("home.skills")}
    </TipButton>
  );
}

type Props = {
  value: string;
  onChange: (text: string) => void;
  onSend: () => void;
  /** Why Send cannot run now (translated, null when it can); shown in its tooltip and as its description. */
  reason: string | null;
  folder: string | null;
  recent: string[];
  onFolder: (folder: string) => void;
  /** The id of the error line that is about the folder (the chip points at it). */
  folderErrorId?: string;
  /** A create is waiting for the bridge: the choices are frozen. */
  busy: boolean;
  /** Raised each time the person opens Home (rail, "+", palette): the message box takes focus. 0 = never asked. */
  focusKey?: number;
  /** Open the model picker once (see ModelChip); `onModelOpened` clears the request. */
  modelOpen?: boolean;
  onModelOpened?: () => void;
  /** Another composer reusing this one (Continue in chela): its own message-box id and placeholder. */
  inputId?: string;
  placeholder?: string;
  /** A bot the next task is bound to (#356): its chip (with a clear button) replaces the folder and model chips. */
  bot?: { emoji: string; name: string; onClear: () => void };
};

/** "🧾 name ×": the bot the next task starts with. The × goes back to the folder and model chips. */
function BotChip({ emoji, name, onClear, disabled }: { emoji: string; name: string; onClear: () => void; disabled: boolean }) {
  const { t } = useTranslation();
  return (
    <span data-chip="bot" className="inline-flex min-h-[30px] max-w-full items-center rounded-[9px] border border-accent/45 bg-accent/[.08]">
      <span className="flex min-w-0 items-center gap-1.5 ps-2.5 text-12.5 font-semibold text-fg">
        <span aria-hidden="true">{emoji}</span>
        <bdi dir="auto" className="block min-w-0 max-w-[200px] truncate">{name}</bdi>
        <span className="sr-only">{t("bots.selected", { name })}</span>
      </span>
      <button type="button" data-bot-clear aria-label={t("bots.unselect")} aria-disabled={disabled || undefined} onClick={() => { if (!disabled) onClear(); }}
        className="grid size-7 place-items-center rounded-lg text-muted hover:bg-ctl-h hover:text-fg aria-disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        <span aria-hidden="true">×</span>
      </button>
    </span>
  );
}

/** Home's composer (v6 `05-home`): the message box, then folder + Safety, Skills, the model picker and Send. */
export function HomeComposer({ value, onChange, onSend, reason, folder, recent, onFolder, busy, folderErrorId, focusKey = 0, modelOpen = false, onModelOpened, inputId = "home-input", placeholder, bot }: Props) {
  const { t } = useTranslation();
  const field = useRef<HTMLTextAreaElement>(null);
  const picking = useRef(modelOpen);
  picking.current = modelOpen;
  useEffect(() => {
    // A pending "open the model picker" request owns focus (the chip, or the picker); the message box must not take it.
    if (focusKey > 0 && !picking.current) field.current?.focus();
  }, [focusKey]);
  // Grow with the text up to six lines, then scroll inside the box (the page never grows past the window).
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter is a new line; Enter that confirms an input-method choice (Thai, Japanese…) is not a send.
    // WebKit (the macOS app's WKWebView) ends the composition before that Enter's keydown, so `isComposing` is already
    // false there; its keyCode is still 229.
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (reason === null) onSend();
  };
  return (
    <form className={COMPOSER_BOX} onSubmit={(event) => { event.preventDefault(); if (reason === null) onSend(); }}>
      <label htmlFor={inputId} className="sr-only">{t("chat.input_label")}</label>
      <textarea ref={field} id={inputId} rows={3} value={value} placeholder={placeholder ?? t("home.placeholder")}
        readOnly={busy} aria-readonly={busy || undefined}
        onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown}
        className={`${COMPOSER_INPUT} min-h-[4.5rem] max-h-40`} />
      <div className="flex items-end gap-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {bot ? <BotChip {...bot} disabled={busy} /> : <ContextChips folder={folder} recent={recent} onFolder={onFolder} disabled={busy} describedBy={folderErrorId} />}
          <SkillsChip />
          {!bot && <ModelChip disabled={busy} openRequest={modelOpen} onOpened={onModelOpened} />}
        </div>
        <TipButton type="submit" reason={reason} side="below-end" data-task-action="send"
          className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-full bg-accent p-0 text-accent-fg hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
          <SendGlyph />
          <span className="sr-only">{t("home.send")}</span>
        </TipButton>
      </div>
    </form>
  );
}
