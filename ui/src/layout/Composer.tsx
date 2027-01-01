import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useSkillsPicker } from "../chat/SkillsPicker";
import { plainText } from "../i18n/plain";
import { buttonClasses, FOCUS_INSET } from "../ui/Button";
import { FIELD_FOCUS_WITHIN } from "../ui/Field";
import { IconButton } from "../ui/IconButton";
import { TipButton } from "../ui/Tooltip";
import { AllowAllDialog } from "./AllowAll";
import { AttachButton, AttachmentModelWarning, AttachNotices, FileChips, type Attach } from "./AttachFiles";
import type { AttachedFile } from "../bridge/attach";
import { useSection } from "./AppShell";
import { ContextChips } from "./FolderChip";
import { useModelChoice } from "./model-choice";
import { ModelChip } from "./ModelChip";
import { AskNotice } from "./AskNotice";
import { useAskAvailable, useSafetyChoice, useSafetyMode } from "./safety";

/** The box both composers sit in (v6 `.box`): the Home one here, the task one in Chat. */
export const COMPOSER_BOX =
  `flex shrink-0 flex-col gap-1 rounded-xl border border-line-subtle bg-ctl p-2 ${FIELD_FOCUS_WITHIN}`;
export const COMPOSER_INPUT =
  "block w-full resize-none overflow-y-auto bg-transparent px-2 py-1.5 text-14.5 placeholder:text-muted focus:outline-none focus-visible:outline-none forced-colors:focus:[outline-style:none]";

/** The decorative boundary between a visible attachment list and the message input. */
export function ComposerAttachmentDivider() {
  return <div data-attach-divider aria-hidden="true" className="mx-1 border-t border-row-line" />;
}

/** The round Send button (v6 `.send`, 34px). A refused send stays focusable and says why. */
export function SendGlyph() {
  return (
    <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" /></svg>
  );
}

/**
 * "/ Skills" (v6 P0-2). On Home it is the way to the Skills page: it lists no skill names and starts no skill; typing "/" in the
 * message is just text. Inside a task chat (#467) it opens the searchable skill list instead and never leaves the chat.
 */
export function SkillsChip() {
  const { t } = useTranslation();
  const { show } = useSection();
  const picker = useSkillsPicker();
  const chip = useRef<HTMLButtonElement>(null);
  return (
    <TipButton ref={chip} label={t(picker ? "chat.skills.chip_hint" : "home.skills_hint")} side="above-start" data-chip="skills"
      {...(picker && { "aria-haspopup": "dialog" as const, "aria-expanded": picker.open })}
      onActivate={() => (picker ? picker.toggleFromChip(chip.current!) : show("skills", { focusHeading: true }))}
      className={`inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-md px-2.5 text-12.5 font-semibold text-text2 hover:bg-ctl-h hover:text-fg ${FOCUS_INSET}`}>
      <span aria-hidden="true" className="font-mono text-accent-t">/</span>
      {t("home.skills")}
    </TipButton>
  );
}

/** What an open "Allow all" dialog is about, taken when it opened; a task it confirms starts with exactly this. */
export type Confirmed = { folder: string; text: string; model: string | null; files?: readonly AttachedFile[] };

type Props = {
  value: string;
  onChange: (text: string) => void;
  /** `confirmed` is set only when the person has just confirmed "Allow all" for this task in the dialog: what they confirmed. */
  onSend: (confirmed: Confirmed | null) => void;
  /** Why Send cannot run now (translated, null when it can); shown in its tooltip and as its description. */
  reason: string | null;
  folder: string | null;
  recent: string[];
  onFolder: (folder: string) => void;
  /** The id of the error line that is about the folder (the chip points at it). */
  folderErrorId?: string;
  /** A create is waiting for the bridge: the choices are frozen. */
  busy: boolean;
  /**
   * A create is waiting: the folder and Safety menu closes and stays shut. A preference save is not one (a Safety pick
   * saves, and the menu must stay open for the switch under it). Absent: `busy`.
   */
  frozen?: boolean;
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
  /** "Add files" for this composer (Home only; absent: not offered). */
  attach?: Attach;
};

/** "🧾 name ×": the bot the next task starts with. The × goes back to the folder and model chips. */
function BotChip({ emoji, name, onClear, disabled }: { emoji: string; name: string; onClear: () => void; disabled: boolean }) {
  const { t } = useTranslation();
  return (
    <span data-chip="bot" className="inline-flex max-w-full items-center rounded-md border border-ring/45 bg-accent/[.08]">
      <span className="flex min-w-0 items-center gap-1.5 ps-2.5 pe-1 text-12.5 font-semibold text-fg">
        <span aria-hidden="true">{emoji}</span>
        <bdi dir="auto" className="block min-w-0 max-w-[200px] truncate">{name}</bdi>
        <span className="sr-only">{t("bots.selected", { name })}</span>
      </span>
      <IconButton data-bot-clear aria-label={plainText(t("bots.unselect"))} aria-disabled={disabled || undefined} onClick={() => { if (!disabled) onClear(); }}>
        <span aria-hidden="true">×</span>
      </IconButton>
    </span>
  );
}

/** Home's composer (v6 `05-home`): the message box, then folder + Safety, Skills, the model picker and Send. */
export function HomeComposer({ value, onChange, onSend, reason, folder, recent, onFolder, busy, folderErrorId, focusKey = 0, modelOpen = false, onModelOpened, inputId = "home-input", placeholder, bot, frozen, attach }: Props) {
  const { t } = useTranslation();
  const field = useRef<HTMLTextAreaElement>(null);
  // Asking is on and the host says its chela cannot: nothing is sent until it is turned off (or chela can again).
  const { ask, allowAll } = useSafetyChoice();
  // A bot's task never takes "Allow all": its composer ignores the pick.
  const full = useSafetyMode() === "choose" && allowAll && !bot;
  // "Allow all" never asks, so a chela that cannot ask does not stop it.
  const askBlocked = useAskAvailable() === false && ask === true && !full;
  const blocked = reason ?? (askBlocked ? t("safety.ask_unavailable") : null);
  const askNoticeId = `${inputId}-ask`;
  const send = useRef<HTMLButtonElement>(null);
  const { sendId: model, selected } = useModelChoice();
  const shownModel = selected?.id ?? null;
  const [confirming, setConfirming] = useState<(Confirmed & { shownModel: string | null }) | null>(null);
  // What the dialog was about no longer holds (the link dropped, two tasks open, another pick, folder, model or message):
  // it closes unanswered.
  const stale = confirming !== null
    && (!full || blocked !== null || folder !== confirming.folder || shownModel !== confirming.shownModel || value !== confirming.text || attach?.files !== confirming.files);
  useEffect(() => { if (stale) setConfirming(null); }, [stale]);
  const submit = () => {
    if (blocked !== null) return;
    if (!full) { onSend(null); return; }
    // Send is unavailable without a folder; nothing to confirm.
    if (folder === null) return;
    // Safari does not focus a clicked button: focus it, so the dialog gives focus back to Send.
    send.current?.focus();
    setConfirming({ folder, text: value, model, shownModel, files: attach?.files });
  };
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
    // A held Enter must not open the dialog again the moment it closes.
    if (!event.repeat) submit();
  };
  // Added files and refusals make the composer taller: bring its box and Send back into view.
  const whole = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if ((attach?.files.length ?? 0) > 0 || attach?.refused || attach?.outside) whole.current?.scrollIntoView?.({ block: "nearest" });
  }, [value, attach?.files.length, attach?.refused, attach?.outside]);
  const form = (
    <form data-composer className={COMPOSER_BOX} onSubmit={(event) => { event.preventDefault(); submit(); }}>
      {askBlocked && <AskNotice id={askNoticeId} composer={inputId} />}
      {attach && <FileChips attach={attach} />}
      {attach?.available && (attach.files.length > 0 || attach.outside) && <ComposerAttachmentDivider />}
      {attach && <AttachmentModelWarning attach={attach} />}
      <label htmlFor={inputId} className="sr-only">{t("chat.input_label")}</label>
      <textarea ref={field} id={inputId} rows={3} value={value} placeholder={placeholder ?? t("home.placeholder")}
        readOnly={busy} aria-readonly={busy || undefined}
        onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown} onPaste={attach?.paste}
        className={`${COMPOSER_INPUT} min-h-[4.5rem] max-h-40 [@media(max-height:700px)]:max-h-24`} />
      <div className="flex items-end gap-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {bot ? <BotChip {...bot} disabled={busy} /> : <ContextChips folder={folder} recent={recent} onFolder={onFolder} disabled={frozen ?? busy} describedBy={folderErrorId} />}
          {attach && <AttachButton attach={attach} />}
          <SkillsChip />
          {!bot && <ModelChip disabled={busy} openRequest={modelOpen} onOpened={onModelOpened} />}
        </div>
        <TipButton ref={send} type="submit" reason={blocked} side="below-end" data-task-action="send"
          aria-describedby={askBlocked && reason === null ? askNoticeId : undefined}
          className={buttonClasses({ shape: "round" })}>
          <SendGlyph />
          <span className="sr-only">{t("home.send")}</span>
        </TipButton>
      </div>
      {confirming !== null && !stale && (
        <AllowAllDialog folder={confirming.folder} opener={send.current} onCancel={() => setConfirming(null)}
          onConfirm={() => { setConfirming(null); onSend({ folder: confirming.folder, text: confirming.text, model: confirming.model, ...(confirming.files && { files: confirming.files }) }); }} />
      )}
    </form>
  );
  if (!attach) return form;
  return (
    <div ref={whole} className="flex flex-col gap-2">
      <AttachNotices attach={attach} showModelWarning={false} />
      {form}
    </div>
  );
}
