import { useFocusFallback } from "./focus-fallback";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { BreakHints } from "../i18n/BreakHints";
import { hasNativePicker, notifyLang, pickFolder, PICKER_FAILED, PICKER_WAIT } from "../bridge/desktop";
import { BOT_EMOJI, spoofable, type Bot } from "../bridge/management";
import { BOT_CAPS, type BotLanguage } from "../bots/setup-prompt";
import { Icon } from "../ui/icons";
import { basename, tabStops } from "./folder";
import { modelLabel, useModelChoice } from "./model-choice";
import { Field as TextField, FieldArea } from "../ui/Field";
import { Select } from "../ui/Select";
import { isTypingIme } from "./shortcuts";
import { useEscapeFromBody } from "./useEscapeFromBody";
import { usePickerWait } from "./usePickerWait";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Badge } from "../ui/Badge";
import { Notice } from "../ui/Notice";
import type { LinkStatus } from "../bridge/manager-client";

/** What the form hands back. `role`..`language` are used once by the setup prompt and never stored. */
export type BotDraft = {
  name: string; emoji: string; folder: string; model: string | null;
  role: string; personality: string; rules: string; callMe: string; language: BotLanguage;
};
/** Answers a preset (the new-bot gallery) can pre-fill. */
export type BotPresetDraft = Partial<Pick<BotDraft, "name" | "emoji" | "role" | "personality" | "rules" | "callMe">>;

/** The bridge counts a folder in UTF-8 bytes (a Thai path is 3 bytes a character). */
const FOLDER_LIMIT = 1024;
const LABEL = "text-13 font-semibold text-fg";

type Field = "name" | "role" | "personality" | "rules" | "callMe" | "folder";
type Errors = Partial<Record<Field, string>>;

/** The language the reply defaults to: the app's own. */
function defaultLanguage(language: string | undefined): BotLanguage {
  return language === "th" ? "th" : language === "ja" ? "ja" : language?.startsWith("zh") ? "zh" : "en";
}
const LANGUAGES: { value: BotLanguage; key: string }[] = [
  { value: "en", key: "settings.lang_en" }, { value: "th", key: "settings.lang_th" },
  { value: "ja", key: "settings.lang_ja" }, { value: "zh", key: "settings.lang_zh_hans" },
];
const length = (text: string) => [...text].length;

export function BotForm({ mode, bot, preset, blocked = null, saving = false, unanswered = false, error = null, again, canApplyAgain = true, link = "ready", onRetry, onSubmit, onCancel, onBack }: {
  mode: "new" | "edit";
  /** The bot being edited. */
  bot?: Bot;
  /** Answers to start from (a preset picked in the gallery). */
  preset?: BotPresetDraft;
  /** The i18n key of why Create cannot run now (two tasks open, no Safety choice), or null. */
  blocked?: string | null;
  /** The save is waiting for the host. */
  saving?: boolean;
  /** This form's own save was sent and the host has not answered it (a write for another bot, or one the host already accepted, is not). */
  unanswered?: boolean;
  /** The i18n key of why the last save failed. */
  error?: string | null;
  /** A stale refusal kept this draft (#404): "offered" shows one action that applies the change again over the latest bot; "gone" says the re-apply was refused too. */
  again?: "offered" | "gone";
  /** The action can work now: the link is up and the snapshot after the refusal is on the page. */
  canApplyAgain?: boolean;
  /** The management link's state. Once a ready link is not ready (closed, connecting, failed) the form shows a notice, and Try again while it is "failed", because the page behind it is inert (#416). */
  link?: LinkStatus;
  /** Starts a new connection; without it the form shows no Try again. It never sends the save again: the person presses Save. */
  onRetry?: () => void;
  onSubmit: (draft: BotDraft) => void;
  onCancel: () => void;
  /** New bot from the gallery only: back to the gallery to pick another start. */
  onBack?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { models, defaultModel } = useModelChoice();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  // What the form may do now, read after the folder dialog closes: the props can change while it is open.
  const live = useRef({ blocked, saving });
  live.current = { blocked, saving };
  // Bumped when the form is cancelled or unmounted: a folder dialog answering later must not create the bot (#366).
  const epoch = useRef(0);
  // Layout cleanup runs during unmount itself, before any later picker reply can land.
  useLayoutEffect(() => () => { epoch.current += 1; }, []);
  const cancel = () => { epoch.current += 1; onCancel(); };
  useEscapeFromBody(cancel); // focus on the page body after a mouse click in WebKit (#426)
  // The stored values the form opened with: a folder the person did not touch goes back byte-identical, never trimmed (#389).
  const opened = useRef(bot);
  const [name, setName] = useState(bot?.name ?? preset?.name ?? "");
  const [emoji, setEmoji] = useState(bot?.emoji ?? preset?.emoji ?? BOT_EMOJI[0]);
  const [role, setRole] = useState(preset?.role ?? "");
  const [personality, setPersonality] = useState(preset?.personality ?? "");
  const [rules, setRules] = useState(preset?.rules ?? "");
  const [callMe, setCallMe] = useState(preset?.callMe ?? "");
  const [language, setLanguage] = useState<BotLanguage>(() => defaultLanguage(i18n.resolvedLanguage ?? i18n.language));
  const [folder, setFolder] = useState(bot?.folder ?? "");
  const [model, setModel] = useState<string>(bot?.model ?? "");
  const [errors, setErrors] = useState<Errors>({});
  const [pickError, setPickError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [waiting, recheckWait] = usePickerWait();
  const canPick = hasNativePicker();
  const creating = mode === "new";
  const retryButton = useRef<HTMLButtonElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  // The link dropped while the form is open (#416): latched from the prop during render, so the notice shows as soon as a
  // ready link is closed/connecting/failed (it can redial without ever failing) and goes only when the link is ready again.
  const [seenLink, setSeenLink] = useState(link);
  const [lost, setLost] = useState(link !== "ready" && onRetry !== undefined);
  const [recovered, setRecovered] = useState(false);
  if (link !== seenLink) {
    setSeenLink(link);
    if (link !== "ready" && onRetry) { setLost(true); setRecovered(false); }
    else if (link === "ready" && lost) { setLost(false); setRecovered(true); }
  }
  // Closed/connecting: the manager is redialing, and retry() could not act. Only "failed" can be retried.
  const reconnecting = lost && link !== "failed";
  // This form's save was sent and has no answer: the notice must not say "not saved" then. A write that is not this form's, or one the host accepted, says nothing about it.
  const unconfirmed = unanswered || error === "bots.unconfirmed";
  const lostBody = unconfirmed ? "bots.link_lost_unconfirmed" : "bots.link_lost";
  // "Saving…" only while this form's own write is pending and the link is up: a lost link means no answer is coming, so the button shows its normal label (disabled below) instead of spinning.
  const spinning = saving && !lost;
  const shownError = lost && error === "bots.unconfirmed" ? null : error;
  // The stale notice (#404) says it in the form; the error line keeps the text for the screen reader only, so it is not shown twice.
  const againNotice = !lost && again !== undefined;
  const againAbled = canApplyAgain && !saving && blocked === null;

  // Like the shortcuts sheet: everything behind the dialog is inert while it is open, and focus starts on the first field.
  useLayoutEffect(() => {
    const marked: Element[] = [];
    for (const sibling of document.body.children) {
      if (sibling !== root.current && !sibling.hasAttribute("inert")) {
        sibling.setAttribute("inert", "");
        marked.push(sibling);
      }
    }
    dialog.current?.querySelector<HTMLElement>("input,textarea,select,button")?.focus();
    return () => marked.forEach((el) => el.removeAttribute("inert"));
  }, []);

  // Focus follows the notice: onto Try again when it appears under the Save button (not when the person is typing),
  // and onto Save when it goes away with focus lost. The form mounting already lost keeps focus on the first field.
  const againButton = useRef<HTMLButtonElement>(null);
  const againBox = useRef<HTMLDivElement>(null);
  const formStatus = useRef<HTMLParagraphElement>(null);
  const wasAgain = useRef(again);
  useLayoutEffect(() => {
    if (wasAgain.current === again) return;
    wasAgain.current = again;
    if (again !== "offered") return;
    const box = dialog.current;
    const active = document.activeElement;
    // The action appears under the fields: focus follows it unless the person is typing in a field.
    if (active === submitButton.current || active === box || active === document.body || active === null || !box?.contains(active)) againButton.current?.focus();
  }, [again]);
  // The one focus rule (#404): when the action that held focus goes away (unconfirmed, refused again, link lost), focus goes to the form's status.
  // During an outage the status is empty, so focus goes to the link-loss control (its label is the text), which the notice below always offers.
  useFocusFallback(againBox, formStatus, () => (lost ? retryButton.current : null));
  const wasLost = useRef(lost);
  useLayoutEffect(() => {
    if (wasLost.current === lost) return;
    wasLost.current = lost;
    const box = dialog.current;
    const active = document.activeElement;
    if (lost) {
      if (active === submitButton.current || active === box || active === document.body || active === null || !box?.contains(active)) retryButton.current?.focus();
    } else if (!box?.contains(active)) {
      // No tabIndex on the dialog for a fallback: a focusable dialog would take the focus of a click on plain text, which the Escape handling relies on staying on the body (#426).
      submitButton.current?.focus();
    }
  }, [lost]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isTypingIme(event.nativeEvent)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === "Tab" && dialog.current) {
      const stops = tabStops(dialog.current);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }

  async function choose() {
    if (waiting || picking) return;
    setPickError(null);
    setPicking(true);
    const turn = epoch.current;
    const picked = await pickFolder("bot_folder", notifyLang(i18n.language));
    if (turn !== epoch.current) return;
    setPicking(false);
    recheckWait();
    if (picked.kind === "picked") { setFolder(picked.path); setErrors((all) => ({ ...all, folder: undefined })); }
    else if (picked.kind === "failed") setPickError(PICKER_FAILED);
    else if (picked.kind === "wait") setPickError(PICKER_WAIT);
  }

  function validate(folderValue: string = folder): Errors {
    const found: Errors = {};
    const trimmed = name.trim();
    if (trimmed === "") found.name = "bots.name_required";
    else if (length(trimmed) > BOT_CAPS.name) found.name = "bots.too_long";
    else if (spoofable(trimmed)) found.name = "bots.name_unsafe";
    if (creating) {
      if (role.trim() === "") found.role = "bots.role_required";
      else if (length(role.trim()) > BOT_CAPS.role) found.role = "bots.too_long";
      if (length(personality.trim()) > BOT_CAPS.personality) found.personality = "bots.too_long";
      if (length(rules.trim()) > BOT_CAPS.rules) found.rules = "bots.too_long";
      if (length(callMe.trim()) > BOT_CAPS.callMe) found.callMe = "bots.too_long";
    }
    const path = folderValue.trim();
    if (path === "") found.folder = "bots.folder_required";
    else if (new TextEncoder().encode(path).length > FOLDER_LIMIT) found.folder = "bots.folder_too_long";
    else if (spoofable(path)) found.folder = "bots.folder_unsafe";
    return found;
  }

  const FIELDS = ["name", "role", "personality", "rules", "callMe", "folder"] as const;

  function finish(path: string) {
    onSubmit({
      name: name.trim(), emoji, folder: mode === "edit" && path === opened.current?.folder ? path : path.trim(), model: model === "" ? null : model,
      role: role.trim(), personality: personality.trim(), rules: rules.trim(), callMe: callMe.trim(), language,
    });
  }

  // Create with no folder yet opens the folder dialog, and a pick creates the bot: one click fewer (#366).
  // Only the folder may be missing, so the person has already seen and filled every other field.
  async function pickThenCreate() {
    setPickError(null);
    setPicking(true);
    const turn = epoch.current;
    const picked = await pickFolder("bot_folder", notifyLang(i18n.language));
    // Cancelled or closed while the dialog was open: nothing is created and nothing changes.
    if (turn !== epoch.current) return;
    setPicking(false);
    recheckWait();
    if (picked.kind === "picked") {
      setFolder(picked.path);
      const found = validate(picked.path);
      setErrors(found);
      const first = FIELDS.find((field) => found[field]);
      if (first) dialog.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
      // The form may have been blocked or started saving while the dialog was open: nothing is created then.
      else if (live.current.blocked === null && !live.current.saving) finish(picked.path);
      return;
    }
    if (picked.kind === "failed") setPickError(PICKER_FAILED);
    else if (picked.kind === "wait") setPickError(PICKER_WAIT);
    else setErrors({ folder: "bots.folder_required" });
    dialog.current?.querySelector<HTMLElement>('[data-field="folder"]')?.focus();
  }

  function submit() {
    if (blocked !== null || saving || picking) return;
    const found = validate();
    const first = FIELDS.find((field) => found[field]);
    if (first === "folder" && found.folder === "bots.folder_required" && FIELDS.every((field) => field === "folder" || !found[field]) && canPick && !waiting) {
      setErrors({});
      void pickThenCreate();
      return;
    }
    setErrors(found);
    if (first) {
      dialog.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
      return;
    }
    finish(folder);
  }

  const message = (field: Field) => errors[field] ? <p id={`${id}-${field}-error`} role="alert" className="text-13 text-warn"><BreakHints text={t(errors[field])} /></p> : null;
  const describe = (field: Field) => errors[field] ? `${id}-${field}-error` : undefined;
  const text = (field: "name" | "personality" | "callMe", value: string, set: (value: string) => void, label: string, optional = false) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={`${id}-${field}`} className={LABEL}><BreakHints text={label} />{optional && <span className="font-normal text-muted"> ({t("bots.optional")})</span>}</label>
      <TextField id={`${id}-${field}`} data-field={field} dir="auto" value={value} autoComplete="off" spellCheck={false}
        aria-invalid={errors[field] ? true : undefined} aria-describedby={describe(field)} aria-required={optional ? undefined : true}
        onChange={(event) => { set(event.target.value); setErrors((all) => ({ ...all, [field]: undefined })); }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || isTypingIme(event.nativeEvent)) return;
          event.preventDefault();
          submit();
        }}
        className="w-full" />
      {message(field)}
    </div>
  );
  const area = (field: "role" | "rules", value: string, set: (value: string) => void, label: string, required: boolean) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={`${id}-${field}`} className={LABEL}><BreakHints text={label} />{!required && <span className="font-normal text-muted"> ({t("bots.optional")})</span>}</label>
      <FieldArea id={`${id}-${field}`} data-field={field} dir="auto" rows={3} value={value} spellCheck={false}
        aria-invalid={errors[field] ? true : undefined} aria-describedby={describe(field)} aria-required={required ? true : undefined}
        onChange={(event) => { set(event.target.value); setErrors((all) => ({ ...all, [field]: undefined })); }}
        className="w-full" />
      {message(field)}
    </div>
  );
  const shownFolder = folder === "" ? null : spoofable(folder) ? t("ctx.folder_unshown") : basename(folder);
  // A model the bot has but the catalog no longer offers still shows (and keeps) its id until the person picks another.
  const stale = bot?.model && !models.some((m) => m.id === bot.model) ? bot.model : null;
  return createPortal(
    <div ref={root} className="fixed inset-0 z-[75] flex items-start justify-center bg-black/45 px-4 pt-10">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} data-bot-form={mode} onKeyDown={onKeyDown}
        className="max-h-[calc(100vh-70px)] w-full max-w-[560px] overflow-auto rounded-2xl border border-line-subtle bg-raised text-fg shadow-modal">
        <div className="flex items-center justify-between gap-4 border-b border-line px-4 py-3">
          <h2 id={`${id}-title`} className="text-lg font-semibold"><BreakHints text={t(creating ? "bots.form_title_new" : "bots.form_title_edit")} /></h2>
          <IconButton aria-label={t("shortcuts.close")} onClick={cancel}>
            <Icon name="x" />
          </IconButton>
        </div>
        <form className="flex flex-col gap-3.5 px-4 py-4" onSubmit={(event) => { event.preventDefault(); submit(); }} noValidate>
          {text("name", name, setName, t("bots.name"))}
          <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
            <legend className={`${LABEL} mb-1 p-0`}>{t("bots.emoji")}</legend>
            <div className="flex flex-wrap gap-1.5">
              {BOT_EMOJI.map((option) => (
                <label key={option} className="cursor-pointer has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring rounded-md">
                  <input type="radio" name={`${id}-emoji`} value={option} checked={emoji === option} onChange={() => setEmoji(option)} className="peer sr-only" />
                  <span aria-hidden="true" className="grid size-9 place-items-center rounded-md border border-line-subtle bg-ctl text-lg peer-checked:border-ring peer-checked:bg-accent/[.12]">{option}</span>
                  <span className="sr-only">{option}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {creating && (
            <>
              {area("role", role, setRole, t("bots.role"), true)}
              {text("personality", personality, setPersonality, t("bots.personality"), true)}
              {area("rules", rules, setRules, t("bots.rules"), false)}
              {text("callMe", callMe, setCallMe, t("bots.call_me"), true)}
              <div className="flex flex-col gap-1">
                <label htmlFor={`${id}-language`} className={LABEL}>{t("bots.language")}</label>
                <Select id={`${id}-language`} value={language} onChange={(event) => setLanguage(event.target.value as BotLanguage)} wrapperClassName="w-full">
                  {LANGUAGES.map(({ value, key }) => <option key={value} value={value}>{t(key)}</option>)}
                </Select>
              </div>
            </>
          )}
          <div className="flex flex-col gap-1">
            <span id={`${id}-folder-label`} className={LABEL}>{t("bots.folder")}</span>
            {canPick ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" data-field="folder" aria-describedby={describe("folder")} aria-disabled={picking || waiting || undefined}
                  onClick={() => void choose()}>
                  <span className="inline-flex items-center gap-1.5"><Icon name="folder" size={14} />{t("bots.choose_folder")}</span>
                </Button>
                {shownFolder !== null && <span className="min-w-0 truncate text-13 text-text2" title={spoofable(folder) ? undefined : folder}><bdi dir="ltr" data-bot-folder>{shownFolder}</bdi></span>}
              </div>
            ) : (
              <TextField type="text" data-field="folder" aria-labelledby={`${id}-folder-label`} dir="ltr" value={folder} autoComplete="off" autoCapitalize="off" spellCheck={false}
                placeholder="~/Documents/my-bot" aria-invalid={errors.folder ? true : undefined} aria-describedby={describe("folder")}
                onChange={(event) => { setFolder(event.target.value); setErrors((all) => ({ ...all, folder: undefined })); }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || isTypingIme(event.nativeEvent)) return;
                  event.preventDefault();
                  submit();
                }}
                className="w-full" />
            )}
            <p className="text-xs text-muted"><BreakHints text={t("bots.folder_hint")} /></p>
            {pickError && <p role="alert" className="text-13 text-warn"><BreakHints text={t(pickError)} /></p>}
            {message("folder")}
          </div>
          {creating && (
            <div className="flex flex-col gap-1">
              <span className={LABEL}>{t("settings.safety")}</span>
              <p className="m-0 flex flex-wrap items-center gap-2 text-13">
                <span>{t("bots.safety_required")}</span>
                <Badge>{t("bots.safety_required_chip")}</Badge>
              </p>
              <p className="text-xs text-muted"><BreakHints text={t("bots.safety_hint")} /></p>
            </div>
          )}
          {models.length > 0 && (
            <div className="flex flex-col gap-1">
              <label htmlFor={`${id}-model`} className={LABEL}>{t("bots.model")}</label>
              <Select id={`${id}-model`} value={model} onChange={(event) => setModel(event.target.value)} wrapperClassName="w-full">
                <option value="">{t("bots.model_default")}{defaultModel ? ` (${modelLabel(defaultModel)})` : ""}</option>
                {stale !== null && <option value={stale}>{modelLabel(stale)}</option>}
                {models.map((m) => <option key={m.id} value={m.id}>{modelLabel(m.id)}</option>)}
              </Select>
            </div>
          )}
          {!creating && <p className="text-xs text-muted"><BreakHints text={t("bots.identity_in_folder")} /></p>}
          {blocked !== null && !(lost && blocked === "tabs.reason.offline") && <p role="status" className="text-13 text-warn" data-bot-blocked><BreakHints text={t(blocked)} /></p>}
          <p ref={formStatus} tabIndex={-1} role={shownError ? "alert" : "status"} className={shownError && !(againNotice && (error === "bots.stale" || error === "bots.stale_gone")) ? "text-13 text-warn" : "sr-only"}>{shownError ? <BreakHints text={t(shownError)} /> : spinning ? t("bots.saving") : ""}</p>
          {/* Always mounted, so a screen reader hears the change: assertive once per "failed"; polite while reconnecting, with the same loss detail (the text only changes when the outage or its unconfirmed state does, so it is spoken once). */}
          <p role="alert" className="sr-only" data-bot-link-alert>{lost && link === "failed" ? <>{t("bots.link_lost_title")} <BreakHints text={t(lostBody)} /></> : ""}</p>
          <p role="status" className="sr-only" data-bot-link-status>{reconnecting ? <>{t("status.connecting")} <BreakHints text={t(lostBody)} /></> : recovered ? t("tabs.manager.ready") : ""}</p>
          <div ref={againBox} className="contents">
          {againNotice && (
            <Notice tone="warn" data-bot-again={again} className="flex-wrap"
              action={again === "offered" ? (
                <Button ref={againButton} variant="secondary" size="sm" aria-describedby={`${id}-again`} aria-disabled={!againAbled || undefined}
                  onClick={() => { if (againAbled) submit(); }}>{t(spinning ? "settings.applying" : "settings.apply_again")}</Button>
              ) : undefined}>
              <span id={`${id}-again`}><BreakHints text={t(again === "offered" ? "bots.stale" : "bots.stale_gone")} /></span>
            </Notice>
          )}
          </div>
          {lost && (
            <Notice tone="warn" data-bot-link-lost title={<BreakHints text={t("bots.link_lost_title")} />}
              action={<Button ref={retryButton} variant="secondary" size="sm" aria-describedby={`${id}-link-lost`}
                aria-disabled={reconnecting || undefined}
                onClick={() => { if (!reconnecting) onRetry?.(); }}>{t(reconnecting ? "status.connecting" : "status.retry")}</Button>}>
              <span id={`${id}-link-lost`}><BreakHints text={t(lostBody)} /></span>
            </Notice>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {onBack && <Button variant="secondary" data-bot-back aria-disabled={saving || undefined} onClick={() => { if (!saving) onBack(); }}>{t("bots.back")}</Button>}
            <Button variant="secondary" onClick={cancel}>{t("bots.cancel")}</Button>
            <Button ref={submitButton} type="submit" aria-disabled={blocked !== null || saving || undefined}>
              {t(spinning ? "bots.saving" : creating ? "bots.create_start" : "bots.save")}
            </Button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
