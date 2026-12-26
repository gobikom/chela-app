import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cancelLogin, hostCanSignIn, IN_APP_PROVIDERS, loginProviderOf, nextEvents, openLoginPage, startLogin, type LoginEvent, type LoginProvider, type LoginReason } from "../bridge/ai-login";
import type { Provider } from "../protocol";
import { Button } from "../ui/Button";
import { CopyCommand } from "../ui/CopyCommand";
import { Dialog } from "../ui/Dialog";
import { Notice } from "../ui/Notice";
import { PROVIDER_LETTER, ProviderTile } from "../ui/ProviderTile";
import { LOGIN_COMMAND } from "./login-command";

/**
 * Sign in to an AI subscription from inside the app (#434): one dialog, opened from Settings › AI services and from the sign-in error card. The host
 * runs chela's login and streams typed events (`bridge/ai-login.ts`); this file only draws them. Esc and Cancel work while the login can still be
 * stopped (before chela's `authorized`): after it chela is storing the login, so both are unavailable and the dialog says it is saving.
 */

/** What the dialog shows. */
export type Phase =
  | { kind: "starting" }
  | { kind: "device"; code: string; opened: boolean; waiting: boolean }
  | { kind: "browser"; opened: boolean }
  | { kind: "finishing" }
  | { kind: "success" }
  | { kind: "failed"; reason: LoginReason; retryable: boolean }
  | { kind: "terminal" };

/** The phase after one event. A finished login (success or failure) never changes; after `authorized` only the two terminal events do. */
export function applyEvent(phase: Phase, event: LoginEvent): Phase {
  if (phase.kind === "success" || phase.kind === "failed" || phase.kind === "terminal") return phase;
  if (event.type === "complete") return { kind: "success" };
  if (event.type === "failed") return { kind: "failed", reason: event.reason, retryable: event.retryable };
  if (phase.kind === "finishing") return phase;
  switch (event.type) {
    case "device": return { kind: "device", code: event.code, opened: event.opened, waiting: false };
    case "browser": return { kind: "browser", opened: event.opened };
    case "waiting": return phase.kind === "device" ? { ...phase, waiting: true } : phase;
    case "authorized": return { kind: "finishing" };
  }
}

/** The login can still be stopped: nothing is stored before `authorized`. */
export const cancellable = (phase: Phase): boolean => phase.kind === "starting" || phase.kind === "device" || phase.kind === "browser";

/** The reasons the dialog has words for; any other falls to `other` (the host's list is closed, so this is a guard). */
const REASON_KEYS: Record<LoginReason, string> = {
  timed_out: "timed_out", denied: "denied", network: "network", service: "service", config_invalid: "config_invalid", store: "store", callback: "callback", cancelled: "other", other: "other",
};

type Source = "settings" | "chat";
type OpenOptions = { source?: Source; onSignedIn?: () => void; /** The button pressed, so focus can return to it (Safari does not focus a clicked button). */ opener?: HTMLElement | null };

type SignInValue = {
  /** The row or card may offer Sign in: desktop, a chela that has `login --json`, and a service chela can sign in to. */
  available: (provider: Provider | null) => boolean;
  /** Asks the host once whether it can sign in; a row or card that may offer Sign in calls it when it shows. */
  ensure: () => void;
  open: (provider: Provider, options?: OpenOptions) => void;
  /** The service being signed in to now (its row shows "Signing in…"). */
  active: LoginProvider | null;
  /** The service whose last sign-in was cancelled, until the next one starts. */
  cancelledFor: LoginProvider | null;
  /** Counts successful sign-ins, so a list can refresh its status. */
  signedIn: { provider: LoginProvider; count: number } | null;
};

const NONE: SignInValue = { available: () => false, ensure: () => {}, open: () => {}, active: null, cancelledFor: null, signedIn: null };
const Ctx = createContext<SignInValue>(NONE);
export const useSignIn = () => useContext(Ctx);

type Dialog = { provider: LoginProvider; source: Source; onSignedIn?: () => void; opener: HTMLElement | null };

export function SignInProvider({ children }: { children: ReactNode }) {
  const [can, setCan] = useState(false);
  const asking = useRef(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [cancelledFor, setCancelledFor] = useState<LoginProvider | null>(null);
  const [signedIn, setSignedIn] = useState<SignInValue["signedIn"]>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // Asked only by a row or a card that could offer Sign in, so a page that never shows one makes no host call. The host keeps a real answer.
  const ensure = useCallback(() => {
    if (can || asking.current) return;
    asking.current = true;
    void hostCanSignIn().then((yes) => {
      asking.current = false;
      if (mounted.current) setCan(yes);
    });
  }, [can]);
  const available = useCallback((provider: Provider | null) => can && provider !== null && IN_APP_PROVIDERS.includes(provider), [can]);
  const open = useCallback((provider: Provider, options: OpenOptions = {}) => {
    const login = loginProviderOf(provider);
    if (login === null) return;
    setCancelledFor(null);
    setDialog((now) => now ?? { provider: login, source: options.source ?? "settings", onSignedIn: options.onSignedIn, opener: options.opener ?? null });
  }, []);
  const value = useMemo<SignInValue>(() => ({ available, ensure, open, active: dialog?.provider ?? null, cancelledFor, signedIn }), [available, ensure, open, dialog, cancelledFor, signedIn]);
  return (
    <Ctx.Provider value={value}>
      {children}
      {dialog !== null && (
        <SignInDialog
          provider={dialog.provider}
          source={dialog.source}
          opener={dialog.opener}
          onClose={(result) => {
            if (result === "cancelled") setCancelledFor(dialog.provider);
            if (result === "signed_in") {
              setSignedIn((now) => ({ provider: dialog.provider, count: (now?.count ?? 0) + 1 }));
              dialog.onSignedIn?.();
            }
            setDialog(null);
          }}
        />
      )}
    </Ctx.Provider>
  );
}

const SERVICE_KEY: Record<LoginProvider, string> = { claude: "ai.login.service_claude", chatgpt: "ai.provider.chatgpt", grok: "ai.provider.grok" };
const TILE_PROVIDER: Record<LoginProvider, Provider> = { claude: "anthropic", chatgpt: "chatgpt", grok: "grok" };

/**
 * The login's lifecycle: starts it, follows the host's events and stops it when asked. `run` restarts it (Try again). The sign-in code lives in
 * this state only. Nothing here waits on a timer: the host's long poll returns when there is an event.
 */
function useLoginFlow(provider: LoginProvider, run: number) {
  const [phase, setPhase] = useState<Phase>({ kind: "starting" });
  const [cancelled, setCancelled] = useState(false);
  const id = useRef<number | null>(null);
  const wanted = useRef(false);
  /** Set while the person chose Terminal: the host's stop is then not a cancel (the dialog stays, with the command). */
  const quiet = useRef(false);
  /** The host has stopped it (or it is over): the page must not ask again when it closes. */
  const stopped = useRef(false);
  const now = useRef<Phase>(phase);
  const show = useCallback((next: Phase) => { now.current = next; setPhase(next); }, []);
  useEffect(() => {
    let alive = true;
    id.current = null;
    wanted.current = false;
    quiet.current = false;
    stopped.current = false;
    setCancelled(false);
    show({ kind: "starting" });
    void (async () => {
      const started = await startLogin(provider);
      if (typeof started === "string") {
        if (alive) show({ kind: "failed", reason: started === "unsupported" ? "config_invalid" : "other", retryable: started !== "unsupported" });
        return;
      }
      if (!alive) { void cancelLogin(started.id); return; }
      id.current = started.id;
      if (wanted.current) {
        const answer = await cancelLogin(started.id);
        if (alive && (answer === "cancelled" || answer === "gone")) { stopped.current = true; if (!quiet.current) setCancelled(true); return; }
      }
      let after = 0;
      while (alive) {
        const batch = await nextEvents(started.id, after);
        if (!alive) return;
        if (typeof batch === "string") {
          if (!(now.current.kind === "success" || now.current.kind === "failed")) show({ kind: "failed", reason: "other", retryable: true });
          return;
        }
        for (const event of batch.events) {
          after = event.seq;
          if (event.type === "failed" && event.reason === "cancelled") { stopped.current = true; if (!quiet.current) setCancelled(true); return; }
          show(applyEvent(now.current, event));
        }
        if (batch.done) {
          // The host ended it without a terminal event we could read: a failure, never a silent success.
          if (!(now.current.kind === "success" || now.current.kind === "failed")) show({ kind: "failed", reason: "other", retryable: true });
          return;
        }
      }
    })();
    return () => {
      alive = false;
      // Closed (or the page left) while it could still be stopped: stop it. After `authorized` chela finishes storing by itself.
      if (id.current !== null && cancellable(now.current) && !stopped.current) void cancelLogin(id.current);
    };
  }, [provider, run, show]);
  const cancel = useCallback(async () => {
    if (!cancellable(now.current)) return;
    if (id.current === null) { wanted.current = true; return; }
    const answer = await cancelLogin(id.current);
    // `too_late`: approved while the button was pressed; the events that follow say so.
    if (answer === "cancelled" || answer === "gone") { stopped.current = true; setCancelled(true); }
  }, []);
  const openPage = useCallback(() => { if (id.current !== null) void openLoginPage(id.current); }, []);
  const toTerminal = useCallback(async () => {
    if (!cancellable(now.current)) return;
    quiet.current = true;
    if (id.current === null) wanted.current = true;
    else if ((await cancelLogin(id.current)) === "too_late") { quiet.current = false; return; }
    stopped.current = true;
    show({ kind: "terminal" });
  }, [show]);
  return { phase, cancelled, cancel, openPage, toTerminal };
}

/** The code, one character at a time, as a screen reader should say it. */
function spell(code: string, dash: string): string {
  return [...code].map((c) => (c === "-" ? dash : c)).join(", ");
}

function Wait({ children }: { children: ReactNode }) {
  return (
    <p role="status" aria-live="polite" aria-atomic="true" className="m-0 flex items-center gap-2.5 text-13.5 text-text2">
      <span aria-hidden="true" className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />
      <span>{children}</span>
    </p>
  );
}

export function SignInDialog({ provider, source, opener, onClose }: { provider: LoginProvider; source: Source; opener?: HTMLElement | null; onClose: (result: "closed" | "cancelled" | "signed_in") => void }) {
  const { t } = useTranslation();
  const [run, setRun] = useState(0);
  const { phase, cancelled, cancel, openPage, toTerminal } = useLoginFlow(provider, run);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const ids = useId();
  const service = t(SERVICE_KEY[provider]);
  const command = provider === "chatgpt" ? LOGIN_COMMAND.chatgpt : provider === "grok" ? LOGIN_COMMAND.grok : undefined;
  const stoppable = cancellable(phase);
  useEffect(() => { if (cancelled) onClose("cancelled"); }, [cancelled, onClose]);
  // A new step puts focus on its main control (or on the dialog itself while chela is saving), so a key press never lands on a button that is gone or
  // was the last step's. A change inside a step (the code was copied, "waiting" arrived) moves nothing.
  useEffect(() => {
    const root = box.current?.closest<HTMLElement>('[role="dialog"]');
    (root?.querySelector<HTMLElement>("[data-autofocus]") ?? root)?.focus();
  }, [phase.kind]);
  const shownCode = phase.kind === "device" ? phase.code : "";
  useEffect(() => setCopied(false), [shownCode]);
  const finish = () => onClose(phase.kind === "success" ? "signed_in" : "closed");
  // Esc is Cancel while the login can be stopped, closes a finished one, and does nothing while chela is saving.
  const escape = () => {
    if (stoppable) void cancel();
    else if (phase.kind !== "finishing") finish();
  };
  async function copy() {
    if (phase.kind !== "device") return;
    try {
      await navigator.clipboard.writeText(phase.code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  const title = `${ids}-title`;
  const reason = phase.kind === "failed" ? REASON_KEYS[phase.reason] ?? "other" : null;
  return (
    <Dialog labelledBy={title} opener={opener} onClose={finish} onEscape={escape}>
      <div ref={box} data-sign-in={phase.kind} className="flex flex-col gap-4 px-5 py-5">
        <div className="flex items-center gap-2.5">
          <ProviderTile letter={PROVIDER_LETTER[TILE_PROVIDER[provider]]} />
          <h2 id={title} className="m-0 text-lg font-bold">{phase.kind === "failed" ? t("ai.login.failed.title") : t("ai.login.title", { service })}</h2>
        </div>

        {phase.kind === "starting" && <Wait>{t("ai.login.status")}</Wait>}

        {phase.kind === "device" && (
          <>
            <ol className="m-0 flex list-decimal flex-col gap-4 ps-5 text-13.5 text-text2 marker:text-muted">
              <li className="ps-1">
                <div className="flex flex-col items-start gap-2">
                  <span>{t("ai.login.device.step_open")}</span>
                  <Button data-autofocus="" onClick={openPage}>{t("ai.login.device.open")}</Button>
                </div>
              </li>
              <li className="ps-1">
                <div className="flex flex-col items-start gap-2">
                  <span id={`${ids}-code-label`}>{t("ai.login.device.step_code")}</span>
                  <span className="flex flex-wrap items-center gap-3">
                    <span translate="no" aria-hidden="true" data-sign-in-code="" className="rounded-md border border-line bg-bg px-3 py-1.5 font-mono text-2xl font-semibold tracking-wider text-fg">{phase.code}</span>
                    <span className="sr-only">{spell(phase.code, t("ai.login.spelled.dash"))}</span>
                    <Button variant="secondary" size="sm" aria-describedby={`${ids}-code-label`} onClick={() => void copy()}>{t(copied ? "ai.login.device.copied" : "ai.login.device.copy")}</Button>
                  </span>
                </div>
              </li>
              <li className="ps-1">{t("ai.login.device.step_back")}</li>
            </ol>
            <p className="sr-only" role="status" aria-live="polite">{t("ai.login.device.announce", { spelled: spell(phase.code, t("ai.login.spelled.dash")) })}</p>
            <Wait>{t("ai.login.waiting")}</Wait>
          </>
        )}

        {phase.kind === "browser" && (
          phase.opened ? (
            <>
              <p className="m-0 text-13.5 text-text2">{t("ai.login.browser.opened", { service })}</p>
              <Wait>{t("ai.login.waiting")}</Wait>
            </>
          ) : (
            <>
              <Notice tone="warn" role="status" title={t("ai.login.browser.blocked")}>{t("ai.login.browser.blocked_hint")}</Notice>
              <div><Button data-autofocus="" onClick={openPage}>{t("ai.login.browser.open")}</Button></div>
              <Wait>{t("ai.login.waiting")}</Wait>
            </>
          )
        )}

        {phase.kind === "finishing" && <Wait>{t("ai.login.finishing")}</Wait>}

        {phase.kind === "success" && <Notice tone="ok" role="status">{t(source === "chat" ? "ai.login.success_chat" : "ai.login.success", { service })}</Notice>}

        {phase.kind === "failed" && reason !== null && (
          <Notice tone="bad" role="alert">
            <span>{t(`ai.login.failed.${reason}`)}</span>
            <span className="text-text2">{t("ai.login.failed.nothing_saved")}</span>
          </Notice>
        )}

        {phase.kind === "terminal" && command !== undefined && (
          <div className="flex flex-col gap-2 text-13.5 text-text2">
            <p className="m-0">{t("ai.signin.device_steps")}</p>
            <div><CopyCommand command={command} /></div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {phase.kind === "success" && <Button data-autofocus="" onClick={finish}>{t("ai.login.done")}</Button>}
          {phase.kind === "failed" && phase.retryable && <Button data-autofocus="" onClick={() => setRun((n) => n + 1)}>{t("ai.login.try_again")}</Button>}
          {(phase.kind === "failed" || phase.kind === "terminal") && <Button variant="secondary" data-autofocus={phase.kind === "terminal" || !phase.retryable ? "" : undefined} onClick={finish}>{t("ai.login.close")}</Button>}
          {stoppable && <Button variant="secondary" data-autofocus={phase.kind === "starting" || (phase.kind === "browser" && phase.opened) ? "" : undefined} onClick={() => void cancel()}>{t("ai.login.cancel")}</Button>}
          {stoppable && command !== undefined && <Button variant="ghost" size="sm" onClick={() => void toTerminal()}>{t("ai.login.terminal")}</Button>}
        </div>
      </div>
    </Dialog>
  );
}
