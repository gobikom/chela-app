import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
// Named import: only the version string is bundled, not the rest of package.json.
import { version } from "../../package.json";
import { hasNativePicker, notifyLang, notifyTest, openNotificationSettings } from "../bridge/desktop";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { Notice } from "../ui/Notice";
import { PageTabs, tabId, type PageTab } from "../ui/PageTabs";
import { Popover } from "../ui/Popover";
import { AiServices } from "./AiServices";
import { useChatHistoryControl, useChatImportControl } from "./chat-history";
import { useHeadingFocus, useSection } from "./AppShell";
import { TextSizeSwitch, ThemeSwitch } from "./AppearanceSwitch";
import { Instructions } from "./Instructions";
import { LanguageSwitch } from "./LanguageSwitch";
import { useFocusFallback } from "./focus-fallback";
import { noticesFor, TAB_OF, usePreferences, type Control } from "./preferences";
import { SafetyChoiceSection } from "./SafetyChoice";
import { NOTE, Page } from "./screen";
import { Card } from "../ui/Card";
import { Switch } from "../ui/Switch";
import { SetupCheck, SetupCheckContext } from "./SetupCheck";
import { ChatImport } from "./ChatImport";
import { ImportChatInline } from "./import-chat";

export type SettingsTab = "ai" | "instructions" | "safety" | "display" | "setup" | "history" | "about";

function Row({ label, hint, labelId, hintId, children }: { label: string; hint?: string; labelId?: string; hintId?: string; children: ReactNode }) {
  return (
    <div data-row className="flex min-h-[58px] flex-wrap items-center gap-3 px-4 py-3 text-sm">
      {/* basis-0: the label column asks for 10rem, not for the width of its hint, so a long hint (Japanese) never pushes the control onto its own line. */}
      <div className="flex min-w-[10rem] grow basis-0 flex-col">
        <span id={labelId}>{label}</span>
        {hint && <span id={hintId} className="text-13 text-muted">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

type TestLine = { kind: "attempted" | "unavailable" | "open_failed"; settings: boolean } | null;

export function NotificationsRow() {
  const { t, i18n } = useTranslation();
  const preferences = usePreferences();
  const labelId = useId();
  const hintId = useId();
  const lineId = useId();
  const [line, setLine] = useState<TestLine>(null);
  // Only the newest toggle may write the line: an older test answering late must not show over a newer choice.
  const latest = useRef(0);
  const on = preferences?.notifications ?? false;
  // The switch is off (turned off, or a failed save put it back): no test line may stay or arrive late.
  useEffect(() => {
    if (!on) { latest.current += 1; setLine(null); }
  }, [on]);
  if (!hasNativePicker() || !preferences?.available) return null;
  const toggle = (next: boolean) => {
    const turn = ++latest.current;
    if (!next) { preferences.change({ notifications: next }); setLine(null); return; }
    // The test notice goes out only after the host accepted the save (#411): a refused or offline save puts the switch back.
    preferences.change({ notifications: next }, () => {
      if (turn !== latest.current) return;
      void notifyTest(notifyLang(i18n.language)).then((result) => {
        if (turn !== latest.current || !result) return;
        setLine(result.outcome === "attempted" ? { kind: "attempted", settings: result.settings } : { kind: "unavailable", settings: false });
      });
    });
  };
  const openSettings = () => {
    void openNotificationSettings().then((opened) => {
      if (!opened) setLine((was) => (was ? { kind: "open_failed", settings: was.settings } : was));
    });
  };
  // The test line and its button belong to the description column (same left edge and muted style); the switch stays on its own side whatever the text length (EN, TH, JA, ZH).
  return (
    <div data-row className="flex min-h-[58px] items-start gap-3 px-4 py-3 text-sm">
      <div className="flex min-w-0 grow flex-col">
        <span id={labelId}>{t("settings.notifications")}</span>
        <span id={hintId} className="text-13 text-muted">{t("settings.notifications_hint")}</span>
        {/* Always in the accessibility tree (hidden only by sight while empty) so the result is announced when it appears. The app reports an attempt (the test was handed to the system), not delivery: whether it is shown cannot be checked. */}
        <p id={lineId} role="status" className="m-0 text-13 text-muted empty:sr-only">
          {line && t(line.kind === "attempted" ? (line.settings ? "settings.notifications_test_attempted_settings" : "settings.notifications_test_attempted") : line.kind === "unavailable" ? "settings.notifications_test_failed" : "settings.notifications_open_failed")}
        </p>
        {line?.settings && <div className="mt-1.5"><Button variant="secondary" size="sm" onClick={openSettings}>{t("settings.notifications_open")}</Button></div>}
      </div>
      <Switch data-pref-control="notifications" className="-my-2" aria-labelledby={labelId} aria-describedby={line ? `${hintId} ${lineId}` : hintId}
        checked={preferences.notifications} onChange={toggle} />
    </div>
  );
}

/** The element of a saved control that takes focus: a select, the checked radio of its group, or the switch (#404). */
function controlTarget(control: Control): HTMLElement | null {
  const root = document.querySelector<HTMLElement>(`[data-pref-control="${control}"]`);
  if (!root) return null;
  if (root.matches("select, input, [role=switch]")) return root;
  return root.querySelector<HTMLElement>("input:checked, [role=switch], select");
}


/**
 * Settings › Chat history › Clear (#483, moved from About in #492): shown only where the desktop keeps Earlier chats on this computer. Clear asks first, in a
 * small dialog that starts on Keep; Escape, an outside press and tabbing out all mean Keep. The result is one fixed line.
 */
function ChatHistoryRow({ result }: { result: ReturnType<typeof useHistoryClear> }) {
  const { t } = useTranslation();
  const { open, busy, setOpen, opener, keep, yes, start, close, confirm } = result;
  const titleId = useId();
  const bodyId = useId();
  return (
    <Row label={t("settings.history")} hint={t("settings.history_hint")}>
      <Button ref={opener} variant="secondary" aria-haspopup="dialog" aria-expanded={open} onClick={start}>{t("settings.history_clear")}</Button>
      {open && (
        <Popover anchor={opener.current} label={t("settings.history_clear_title")} labelledBy={titleId} describedBy={bodyId} width={360} onClose={() => setOpen(false)}>
          <div className="flex flex-col gap-1 p-1.5"
            onKeyDown={(event) => {
              // A non-modal dialog: tabbing out of it is "Keep", and the focus goes back to the button that opened it.
              if (event.key !== "Tab") return;
              if ((!event.shiftKey && event.target === yes.current) || (event.shiftKey && event.target === keep.current)) { event.preventDefault(); close(); }
            }}>
            <p id={titleId} className="m-0 text-sm font-semibold text-fg">{t("settings.history_clear_title")}</p>
            <p id={bodyId} className="m-0 mb-2.5 text-13 text-text2">{t("settings.history_clear_confirm")}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button ref={keep} variant="secondary" onClick={close}>{t("settings.history_clear_no")}</Button>
              <Button ref={yes} variant="danger" aria-disabled={busy || undefined} onClick={() => { if (!busy) void confirm(); }}>{t("settings.history_clear_yes")}</Button>
            </div>
          </div>
        </Popover>
      )}
    </Row>
  );
}

const SECTION_HEADING = "m-0 text-xs font-semibold uppercase tracking-[.04em] text-muted";

/**
 * Settings › Chat history (#492): bring a chat in from a file, and Clear. The found-chats picker (PR5) goes above the file link. Where the desktop keeps
 * no history there is nothing to clear, so only the file link shows (plain web, other systems). Results are fixed lines, always mounted so a change
 * is announced; never a path, a file name or chat text (rule #21).
 */
function ChatHistoryTab({ clear }: { clear: ReturnType<typeof useHistoryClear> }) {
  const { t } = useTranslation();
  const importer = useChatImportControl();
  return (
    <div className="flex flex-col gap-3">
      {importer && (
        <section aria-labelledby="history-import-title" className="flex flex-col gap-2">
          <h2 id="history-import-title" className={SECTION_HEADING}>{t("settings.history.import_heading")}</h2>
          <ChatImport importer={importer} rescanKey={clear.cleared} fallbackIntro={t("settings.history.import_intro")}>
            <div>
              <Button variant="ghost" size="sm" data-import-file aria-disabled={importer.busy || undefined} onClick={() => { if (!importer.busy) importer.importFile(); }}>
                {t("settings.history.import_file")}
              </Button>
            </div>
            {/* Only a file pick fails here; a Refresh failure stays in the deck, next to the chat it belongs to. */}
            <ImportChatInline notice={importer.notice?.kind === "refresh_failed" ? null : importer.notice} />
          </ChatImport>
        </section>
      )}
      {clear.kept && (
        <section aria-labelledby="history-clear-title" className="flex flex-col gap-2">
          <h2 id="history-clear-title" className={SECTION_HEADING}>{t("settings.history.clear_heading")}</h2>
          <Card variant="list"><ChatHistoryRow result={clear} /></Card>
        </section>
      )}
      {/* Always mounted so the result is announced when it appears. */}
      <p role="status" data-history-clear-result className={clear.done === "failed" ? "text-sm text-warn" : clear.done === "cleared" ? "text-sm text-muted" : "sr-only"}>
        {clear.done === "cleared" ? t("settings.history_cleared") : clear.done === "failed" ? t("settings.history_clear_failed") : ""}
      </p>
    </div>
  );
}

/** The state of Clear chat history. Kept in Settings, not in the row, so the result line can sit under the card. */
function useHistoryClear() {
  const control = useChatHistoryControl();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"cleared" | "failed" | null>(null);
  // Counts successful Clears, so the import picker looks again (its list was made before the chats were deleted).
  const [cleared, setCleared] = useState(0);
  const opener = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const yes = useRef<HTMLButtonElement>(null);
  // The dialog starts on the safe choice.
  useEffect(() => { if (open) keep.current?.focus(); }, [open]);
  const close = () => { setOpen(false); opener.current?.focus(); };
  return {
    kept: control?.kept === true, open, busy, done, cleared, setOpen, opener, keep, yes, close,
    start: () => { setDone(null); setOpen(true); },
    confirm: async () => {
      if (!control) return;
      setBusy(true);
      const outcome = await control.clear();
      setBusy(false);
      setDone(outcome);
      if (outcome === "cleared") setCleared((n) => n + 1);
      close();
    },
  };
}

/** Only settings that work today; rows without a backend are left out (issue #185). */
export function Settings() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const preferences = usePreferences();
  const themeLabel = useId();
  const themeHint = useId();
  const textSizeLabel = useId();
  const textSizeHint = useId();
  const replayButton = useRef<HTMLButtonElement>(null);
  const historyClear = useHistoryClear();
  const againButton = useRef<HTMLButtonElement>(null);
  const staleBody = useId();
  const { settingsTab, setSettingsTab, historyTab } = useSection();
  const diagnostics = useContext(SetupCheckContext);
  // The native shell can show an unavailable result; a plain browser never shows this tab.
  const showSetup = diagnostics !== null && hasNativePicker();
  const active = (settingsTab === "setup" && !showSetup) || (settingsTab === "history" && !historyTab) ? "ai" : settingsTab;
  const tabs: PageTab<SettingsTab>[] = [
    { id: "ai", label: t("settings.tab.ai") },
    { id: "instructions", label: t("settings.tab.instructions") },
    { id: "safety", label: t("settings.tab.safety") },
    { id: "display", label: t("settings.tab.display") },
    ...(showSetup ? [{ id: "setup" as const, label: t("settings.tab.setup") }] : []),
    ...(historyTab ? [{ id: "history" as const, label: t("settings.tab.history") }] : []),
    { id: "about", label: t("settings.tab.about") },
  ];
  // #404: every notice about saved settings comes from one derived list (`noticesFor`), each scoped to its own controls. This tab
  // shows only its own; the one live region announces them all, wherever the person is (a failure is never silent).
  const available = preferences?.available === true;
  const mine = available && preferences ? noticesFor(preferences, active === "ai" || active === "safety" || active === "display" ? active : "all") : [];
  const everyone = available && preferences ? noticesFor(preferences, "all") : [];
  // On a tab that is not a settings tab (About, Setup) only notices not tied to a control show.
  const here = active === "ai" || active === "safety" || active === "display" ? mine : mine.filter((notice) => notice.controls.length === 0);
  const offeredHere = (here.find((notice) => notice.kind === "offered")?.controls ?? []);
  const applyingHere = here.find((notice) => notice.kind === "offered")?.busy === true;
  const plainHere = here.filter((notice) => notice.kind === "unconfirmed" || notice.kind === "failed");
  const plainAll = everyone.filter((notice) => notice.kind === "unconfirmed" || notice.kind === "failed");
  // The line itself is the live region when nothing else is announced; otherwise the region is screen-reader only and the lines are plain text.
  const inline = plainHere.length > 0 && plainHere.length === plainAll.length && plainAll.length === everyone.length;
  const statusText = everyone.map((notice) => t(notice.kind === "offered" && notice.busy ? "settings.applying" : notice.key)).join(" ");
  const noticeBox = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  // The one focus rule: when the retry action that held focus goes away, focus goes to the control that was just saved, else to the status.
  useFocusFallback(noticeBox, status, () => {
    const saved = (preferences?.applied ?? []).filter((control) => TAB_OF[control] === active);
    const first = (Object.keys(TAB_OF) as Control[]).find((control) => saved.includes(control));
    return first ? controlTarget(first) : null;
  });
  return (
    <Page title={t("settings.title")} heading={heading}>
      <PageTabs group="settings" label={t("settings.title")} tabs={tabs} active={active} onChange={setSettingsTab} focusPanel={active === "setup"}>
        <div ref={noticeBox} className="contents">
          {here.map((notice) => notice.kind === "gone" ? (
            <Notice key="gone" tone="warn" className="flex-wrap">{t(notice.key)}</Notice>
          ) : notice.kind === "offered" ? (
            <Notice key="offered" tone="warn" className="flex-wrap" action={
              <Button ref={againButton} variant="secondary" size="sm" aria-describedby={staleBody}
                aria-disabled={!preferences?.canApplyAgain || applyingHere || undefined}
                onClick={() => { if (preferences?.canApplyAgain && !applyingHere) preferences.applyAgain?.(offeredHere); }}>
                {t(applyingHere ? "settings.applying" : "settings.apply_again")}
              </Button>
            }><span id={staleBody}>{t(notice.key)}</span></Notice>
          ) : notice.kind === "applied" ? (
            <p key="applied" className="m-0 flex items-center gap-1.5 text-13 text-muted"><span aria-hidden="true"><Icon name="check" size={14} /></span>{t(notice.key)}</p>
          ) : inline ? null : (
            <p key={notice.kind} className="m-0 text-sm text-warn">{t(notice.key)}</p>
          ))}
        </div>
        {active === "ai" && <AiServices />}
        {active === "instructions" && <Instructions />}
        {settingsTab === "safety" && (
          <div>
            <p className="mb-3 text-13 text-muted">{t("settings.safety_intro")}</p>
            <SafetyChoiceSection allowCard />
            {preferences?.available && <p className={NOTE}>{t("settings.remembered")}</p>}
          </div>
        )}
        {settingsTab === "display" && (
          <Card variant="list">
            <Row label={t("lang.label")} hint={t("settings.lang_hint")}><LanguageSwitch /></Row>
            <Row label={t("settings.theme")} hint={t("settings.theme_hint")} labelId={themeLabel} hintId={themeHint}>
              <ThemeSwitch labelledBy={themeLabel} describedBy={themeHint} />
            </Row>
            <Row label={t("settings.text_size")} hint={t("settings.text_size_hint")} labelId={textSizeLabel} hintId={textSizeHint}>
              <TextSizeSwitch labelledBy={textSizeLabel} describedBy={textSizeHint} />
            </Row>
            <NotificationsRow />
          </Card>
        )}
        {active === "setup" && diagnostics && (
          <SetupCheck check={diagnostics.setupCheck ?? null} status={diagnostics.status} pending={diagnostics.firstSnapshotPending} onOpenAi={() => {
            setSettingsTab("ai");
            document.getElementById(tabId("settings", "ai"))?.focus();
          }} />
        )}
        {active === "history" && <ChatHistoryTab clear={historyClear} />}
        {settingsTab === "about" && (
          <>
            <Card variant="list">
              <Row label={t("settings.version")}>
                <span className="font-mono text-xs text-muted">{t("settings.version_value", { version })}</span>
              </Row>
              {/* Only where the Welcome can show (the desktop app, which can save). It reopens the overlay and starts nothing. */}
              {preferences?.available && (
                <Row label={t("settings.replay")} hint={t("settings.replay_hint")}>
                  <Button ref={replayButton} variant="secondary" onClick={() => preferences.replay(replayButton.current)}>{t("settings.replay_button")}</Button>
                </Row>
              )}
            </Card>
            <p className="text-sm text-muted">{t("settings.more_soon")}</p>
          </>
        )}
      </PageTabs>
      {preferences?.available && (
        // Always in the page once saving exists, so a screen reader announces the text when it appears. The text is there on every tab
        // (so a failure is announced once, wherever the person is, and never silent), but shown only on the tab of the control that
        // failed (#427); the Home strip still covers every other screen.
        <p ref={status} tabIndex={-1} role="status" className={inline ? "text-sm text-warn" : "sr-only"}>{inline ? plainHere.map((notice) => t(notice.key)).join(" ") : statusText}</p>
      )}
    </Page>
  );
}
