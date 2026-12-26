import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cancelLogin, cancelOpenLogin, hostCanSignIn, IN_APP_PROVIDERS, loginProviderOf, nextEvents, openLoginPage, signInCapabilityKnown, startLogin, type LoginEvent, type LoginProvider, type LoginReason } from "../bridge/ai-login";
import { desktopInvoke } from "../bridge/desktop";
import type { Provider } from "../protocol";
import { Button } from "../ui/Button";
import { CopyCommand } from "../ui/CopyCommand";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/icons";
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
  | { kind: "device"; code: string; waiting: boolean }
  | { kind: "finishing" }
  | { kind: "success" }
  /** `nothingSaved`: the login was stopped or failed before chela's `authorized`, so it is true that nothing was saved. After approval it is not said. */
  | { kind: "failed"; reason: ShownReason; retryable: boolean; nothingSaved: boolean }
  | { kind: "terminal" };

/** What the dialog can say about a failure: the host's closed list, and two reasons only this page knows (another sign-in is open; chela is too old). */
export type ShownReason = LoginReason | "busy" | "busy_other" | "update";

/** The phase after one event. A finished login (success or failure) never changes; after `authorized` only the two terminal events do. */
export function applyEvent(phase: Phase, event: LoginEvent): Phase {
  if (phase.kind === "success" || phase.kind === "failed" || phase.kind === "terminal") return phase;
  if (event.type === "complete") return { kind: "success" };
  if (event.type === "failed") return { kind: "failed", reason: event.reason, retryable: event.retryable, nothingSaved: phase.kind !== "finishing" && event.reason !== "maybe_saved" };
  if (phase.kind === "finishing") return phase;
  switch (event.type) {
    case "device": return { kind: "device", code: event.code, waiting: false };
    case "waiting": return phase.kind === "device" ? { ...phase, waiting: true } : phase;
    case "authorized": return { kind: "finishing" };
  }
}

/** The login can still be stopped: nothing is stored before `authorized`. */
export const cancellable = (phase: Phase): boolean => phase.kind === "starting" || phase.kind === "device";

/** The reasons the dialog has words for; any other falls to `other` (the host's list is closed, so this is a guard). */
const REASON_KEYS: Record<ShownReason, string> = {
  timed_out: "ai.login.failed.timed_out", denied: "ai.login.failed.denied", network: "ai.login.failed.network", service: "ai.login.failed.service",
  config_invalid: "ai.login.failed.config_invalid", store: "ai.login.failed.store", callback: "ai.login.failed.callback", cancelled: "ai.login.failed.other",
  maybe_saved: "ai.login.failed.maybe_saved", other: "ai.login.failed.other", busy: "ai.login.busy", busy_other: "ai.login.busy_other", update: "ai.login.failed.update",
};

/**
 * The words for a failure. A `service` failure the host marked final (the sign-in page was refused as off the service's own domain, or chela said not to retry) must not
 * say "try again in a moment": there is no Try again, so it says what happened and where to go instead (#543). The other reasons name their own next step.
 */
export function failureKey(reason: ShownReason, retryable: boolean): string {
  if (reason === "service" && !retryable) return "ai.login.failed.service_final";
  return REASON_KEYS[reason] ?? REASON_KEYS.other;
}

type Source = "settings" | "chat";
type OpenOptions = { source?: Source; onSignedIn?: () => void; /** The button pressed, so focus can return to it (Safari does not focus a clicked button). */ opener?: HTMLElement | null };

type SignInValue = {
  /** The row or card may offer Sign in: desktop, a chela that has `login --json`, and a service chela can sign in to. */
  available: (provider: Provider | null) => boolean;
  /** Asks the host once whether it can sign in; a row or card that may offer Sign in calls it when it shows. */
  ensure: () => void;
  open: (provider: Provider, options?: OpenOptions) => void;
  /** The host has not yet said whether it can sign in: a row or card waits (a neutral line) instead of drawing the Terminal steps and then replacing them (#543). */
  pending: boolean;
  /** The service being signed in to now (its row shows "Signing in…"). */
  active: LoginProvider | null;
  /** The service whose last sign-in was cancelled, until the next one starts. */
  cancelledFor: LoginProvider | null;
  /** Counts successful sign-ins, so a list can refresh its status. */
  signedIn: { provider: LoginProvider; count: number } | null;
};

const NONE: SignInValue = { available: () => false, ensure: () => {}, open: () => {}, pending: false, active: null, cancelledFor: null, signedIn: null };
const Ctx = createContext<SignInValue>(NONE);
export const useSignIn = () => useContext(Ctx);

type Dialog = { provider: LoginProvider; source: Source; onSignedIn?: () => void; opener: HTMLElement | null };

export function SignInProvider({ children }: { children: ReactNode }) {
  // Where the host already answered (this window) the answer is there at the first paint; on plain web there is nothing to ask.
  const [can, setCan] = useState(() => signInCapabilityKnown() === true);
  const [checked, setChecked] = useState(() => signInCapabilityKnown() !== null || desktopInvoke() === undefined);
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
      if (mounted.current) { setCan(yes); setChecked(true); }
    });
  }, [can]);
  const available = useCallback((provider: Provider | null) => can && provider !== null && IN_APP_PROVIDERS.includes(provider), [can]);
  const open = useCallback((provider: Provider, options: OpenOptions = {}) => {
    const login = loginProviderOf(provider);
    if (login === null) return;
    setCancelledFor(null);
    setDialog((now) => now ?? { provider: login, source: options.source ?? "settings", onSignedIn: options.onSignedIn, opener: options.opener ?? null });
  }, []);
  const value = useMemo<SignInValue>(() => ({ available, ensure, open, pending: !checked, active: dialog?.provider ?? null, cancelledFor, signedIn }), [available, ensure, open, checked, dialog, cancelledFor, signedIn]);
  return (
    <Ctx.Provider value={value}>
      {children}
      {dialog !== null && (
        <SignInDialog
          provider={dialog.provider}
          source={dialog.source}
          opener={dialog.opener}
          onUnsure={() => setSignedIn((now) => ({ provider: dialog.provider, count: (now?.count ?? 0) + 1 }))}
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

const SERVICE_KEY: Record<LoginProvider, string> = { chatgpt: "ai.provider.chatgpt", grok: "ai.provider.grok" };
const TILE_PROVIDER: Record<LoginProvider, Provider> = { chatgpt: "chatgpt", grok: "grok" };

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
        // Nothing ran, so nothing was saved; for `busy` and `update` the reason says it all.
        if (alive) show({ kind: "failed", reason: started === "busy" || started === "busy_other" ? started : started === "unsupported" ? "update" : "other", retryable: started !== "unsupported", nothingSaved: started !== "busy" && started !== "busy_other" && started !== "unsupported" });
        return;
      }
      if (!alive) { void cancelLogin(started.id); return; }
      id.current = started.id;
      if (wanted.current && (await cancelLogin(started.id)) === "cancelled" && alive) { stopped.current = true; if (!quiet.current) setCancelled(true); return; }
      const over = () => now.current.kind === "success" || now.current.kind === "failed";
      // The poll is lost (the call failed, or the host has no such login). The page cannot tell what happened, so it never says "nothing was saved"
      // on a guess: it stops the host's login first, and only a confirmed stop is "nothing saved".
      const lost = async () => {
        stopped.current = true;
        const answer = await cancelLogin(started.id);
        if (!alive || over()) return;
        show(answer === "cancelled" ? { kind: "failed", reason: "other", retryable: true, nothingSaved: true } : { kind: "failed", reason: "maybe_saved", retryable: true, nothingSaved: false });
      };
      let after = 0;
      let retried = false;
      while (alive) {
        const batch = await nextEvents(started.id, after);
        if (!alive) return;
        if (typeof batch === "string") {
          if (over()) return;
          // One failed call is tried again; a second one, or a login the host no longer has, is lost.
          if (batch === "failed" && !retried) { retried = true; continue; }
          await lost();
          return;
        }
        retried = false;
        for (const event of batch.events) {
          after = event.seq;
          if (event.type === "failed" && event.reason === "cancelled") { stopped.current = true; if (!quiet.current) setCancelled(true); return; }
          show(applyEvent(now.current, event));
        }
        if (batch.done) {
          // The host ended it without a terminal event we could read: a failure, never a silent success. After `authorized` it is not "nothing saved".
          if (!over()) show({ kind: "failed", reason: now.current.kind === "finishing" ? "maybe_saved" : "other", retryable: true, nothingSaved: now.current.kind !== "finishing" });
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
    // `too_late`: approved while the button was pressed. `gone`: the login ended and its events were handed over already. Either way the
    // events say how it ended, so only a confirmed stop is a cancel (and never once the login succeeded).
    if (answer === "cancelled" && now.current.kind !== "success") { stopped.current = true; setCancelled(true); }
  }, []);
  const openPage = useCallback(() => { if (id.current !== null) void openLoginPage(id.current); }, []);
  const toTerminal = useCallback(async () => {
    if (!cancellable(now.current)) return;
    quiet.current = true;
    if (id.current === null) wanted.current = true;
    else {
      const answer = await cancelLogin(id.current);
      // Approved (or over) while it was pressed: the dialog goes on with what happens next.
      if (answer === "too_late" || answer === "gone" || !cancellable(now.current)) { quiet.current = false; return; }
    }
    stopped.current = true;
    show({ kind: "terminal" });
  }, [show]);
  return { phase, cancelled, cancel, openPage, toTerminal };
}

/** The code, one character at a time, as a screen reader should say it. */
function spell(code: string, dash: string): string {
  return [...code].map((c) => (c === "-" ? dash : c)).join(", ");
}

/** Status line with a spinner. It is only drawn: what a screen reader hears comes from the dialog's one live region. */
function Wait({ children }: { children: ReactNode }) {
  return (
    <p className="m-0 flex items-center gap-2.5 text-13.5 text-text2">
      <span aria-hidden="true" className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />
      <span>{children}</span>
    </p>
  );
}

/** One numbered step: a circle with the number, then the step. */
function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="mt-px grid size-6 shrink-0 place-items-center rounded-full bg-ctl text-12 font-semibold text-fg">{n}</span>
      <div className="flex min-w-0 flex-col items-start gap-2 pt-0.5 text-13.5 text-text2">{children}</div>
    </li>
  );
}

export function SignInDialog({ provider, source, opener, onClose, onUnsure }: {
  provider: LoginProvider;
  source: Source;
  opener?: HTMLElement | null;
  onClose: (result: "closed" | "cancelled" | "signed_in") => void;
  /** The login may have been saved but the page could not see it end: the status list should be read again. */
  onUnsure?: () => void;
}) {
  const { t } = useTranslation();
  const [run, setRun] = useState(0);
  const { phase, cancelled, cancel, openPage, toTerminal } = useLoginFlow(provider, run);
  // #543: a reloaded page lost the id of the sign-in it started, which the host keeps for about a minute. One click stops it (host-side, for this
  // service only) and starts afresh. While it waits the dialog says so; any answer but a confirmed stop is said in a fixed line, never a silent restart.
  const [aside, setAside] = useState<null | "stopping" | "gone" | "failed" | "saving">(null);
  const here = useRef(true);
  useEffect(() => setAside(null), [run]);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  async function replaceOther() {
    if (aside === "stopping") return;
    setAside("stopping");
    const answer = await cancelOpenLogin(provider);
    if (!here.current) return;
    if (answer === "cancelled") { setAside(null); setRun((n) => n + 1); return; }
    setAside(answer === "gone" ? "gone" : answer === "too_late" ? "saving" : "failed");
  }
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const box = useRef<HTMLDivElement>(null);
  const ids = useId();
  const service = t(SERVICE_KEY[provider]);
  const command = LOGIN_COMMAND[provider];
  const stoppable = cancellable(phase);
  // A late Cancel never wins over a login that already succeeded.
  useEffect(() => { if (cancelled && phase.kind !== "success") onClose("cancelled"); }, [cancelled, phase.kind, onClose]);
  const unsure = phase.kind === "failed" && phase.reason === "maybe_saved";
  const tell = useRef(onUnsure);
  tell.current = onUnsure;
  useEffect(() => { if (unsure) tell.current?.(); }, [unsure]);
  // A new step puts focus on its main control (or on the dialog itself while chela is saving), so a key press never lands on a button that is gone or
  // was the last step's. A change inside a step (the code was copied, "waiting" arrived) moves nothing.
  useEffect(() => {
    const root = box.current?.closest<HTMLElement>('[role="dialog"]');
    (root?.querySelector<HTMLElement>("[data-autofocus]") ?? root)?.focus();
  }, [phase.kind]);
  // The cancel button goes away when there is nothing to cancel (not running, or already saving): focus was on it, so it moves to the dialog's main button.
  useEffect(() => {
    if (aside !== "gone" && aside !== "saving") return;
    const root = box.current?.closest<HTMLElement>('[role="dialog"]');
    (root?.querySelector<HTMLElement>("[data-autofocus]") ?? root)?.focus();
  }, [aside]);
  const shownCode = phase.kind === "device" ? phase.code : "";
  useEffect(() => setCopy("idle"), [shownCode]);
  const finish = () => onClose(phase.kind === "success" ? "signed_in" : "closed");
  // Esc is Cancel while the login can be stopped, closes a finished one, and does nothing while chela is saving.
  const escape = () => {
    if (stoppable) void cancel();
    else if (phase.kind !== "finishing") finish();
  };
  async function copyCode() {
    if (phase.kind !== "device") return;
    try {
      await navigator.clipboard.writeText(phase.code);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }
  const title = `${ids}-title`;
  // After "not running" / "already saving" the old busy line is replaced by the new one, not stacked under it (#545).
  const replacesBusy = phase.kind === "failed" && phase.reason === "busy" && (aside === "gone" || aside === "saving");
  const reasonKey = phase.kind === "failed" ? failureKey(phase.reason, phase.retryable) : null;
  const spelled = phase.kind === "device" ? spell(phase.code, t("ai.login.spelled.dash")) : "";
  // The one live region: mounted with the dialog and empty, then its words change with the step, so every change is announced.
  const base =
    phase.kind === "starting" ? t("ai.login.status")
    : phase.kind === "device" ? t("ai.login.device.announce", { spelled })
    : phase.kind === "finishing" ? t("ai.login.finishing")
    : phase.kind === "success" ? t(source === "chat" ? "ai.login.success_chat" : "ai.login.success", { service })
    : phase.kind === "failed" && reasonKey !== null ? `${t(reasonKey, { service })}${phase.nothingSaved ? ` ${t("ai.login.failed.nothing_saved")}` : ""}`
    : "";
  const asideWords = aside === null ? null : t(`ai.login.busy_${aside}`);
  // Only what is new is announced: the busy sentence was read when it appeared (#545).
  const words = asideWords === null ? base : asideWords;
  const [said, setSaid] = useState("");
  useEffect(() => setSaid(words), [words]);
  const copyLabel = copy === "copied" ? "ai.login.device.copied" : copy === "failed" ? "ai.login.device.copy_failed" : "ai.login.device.copy";
  return (
    <Dialog labelledBy={title} opener={opener} onClose={finish} onEscape={escape}>
      <div ref={box} data-sign-in={phase.kind} className="flex flex-col gap-4 px-5 py-5">
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-sign-in-live="">{said}</p>
        <div className="flex items-center gap-2.5">
          <ProviderTile letter={PROVIDER_LETTER[TILE_PROVIDER[provider]]} />
          <h2 id={title} className="m-0 text-lg font-bold">{phase.kind === "failed" ? t("ai.login.failed.title") : t("ai.login.title", { service })}</h2>
        </div>

        {phase.kind === "starting" && <Wait>{t("ai.login.status")}</Wait>}

        {phase.kind === "device" && (
          <>
            <ol className="m-0 flex list-none flex-col gap-4 p-0">
              <Step n={1}>
                <span>{t("ai.login.device.step_open")}</span>
                <Button data-autofocus="" onClick={openPage}>{t("ai.login.device.open")}<Icon name="external" size={14} /></Button>
              </Step>
              <Step n={2}>
                <span id={`${ids}-code-label`}>{t("ai.login.device.step_code")}</span>
                <span className="flex flex-wrap items-center gap-3">
                  <span translate="no" aria-hidden="true" data-sign-in-code="" className="rounded-lg border border-line bg-bg px-4 py-2.5 font-mono text-2xl font-semibold leading-none tracking-wider text-fg">{phase.code}</span>
                  <span className="sr-only">{spelled}</span>
                  <Button variant="secondary" size="sm" aria-describedby={`${ids}-code-label`} onClick={() => void copyCode()}>{t(copyLabel)}{copy === "idle" && <Icon name="copy" size={14} />}</Button>
                </span>
              </Step>
              <Step n={3}>{t("ai.login.device.step_back")}</Step>
            </ol>
            <Wait>{t("ai.login.waiting")}</Wait>
          </>
        )}

        {phase.kind === "finishing" && <Wait>{t("ai.login.finishing")}</Wait>}

        {phase.kind === "success" && <Notice tone="ok">{t(source === "chat" ? "ai.login.success_chat" : "ai.login.success", { service })}</Notice>}

        {phase.kind === "failed" && reasonKey !== null && !replacesBusy && (
          <Notice tone={unsure ? "warn" : "bad"}>
            <span>{t(reasonKey, { service })}</span>
            {phase.nothingSaved && <span className="text-text2">{t("ai.login.failed.nothing_saved")}</span>}
          </Notice>
        )}

        {asideWords !== null && <p className="m-0 text-13.5 text-text2" data-sign-in-aside={aside}>{asideWords}</p>}

        {(phase.kind === "terminal" || (phase.kind === "failed" && phase.reason === "service" && !phase.retryable)) && command !== undefined && (
          <div className="flex flex-col gap-2 text-13.5 text-text2">
            <p className="m-0">{t("ai.signin.device_steps")}</p>
            <div><CopyCommand command={command} /></div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {stoppable && command !== undefined && <Button variant="ghost" size="sm" className="me-auto" onClick={() => void toTerminal()}>{t("ai.login.terminal")}</Button>}
          {phase.kind === "success" && <Button data-autofocus="" onClick={finish}>{t("ai.login.done")}</Button>}
          {/* After "may have been saved" the next step is to look at the list, so Close is the main button and holds focus; Try again is still there. */}
          {phase.kind === "failed" && phase.retryable && <Button variant={unsure ? "secondary" : undefined} data-autofocus={unsure ? undefined : ""} onClick={() => setRun((n) => n + 1)}>{t("ai.login.try_again")}</Button>}
          {phase.kind === "failed" && phase.reason === "busy" && aside !== "gone" && aside !== "saving" && <Button variant="secondary" aria-disabled={aside === "stopping" || undefined} onClick={() => void replaceOther()}>{t("ai.login.busy_replace")}</Button>}
          {(phase.kind === "failed" || phase.kind === "terminal") && <Button variant={unsure ? undefined : "secondary"} data-autofocus={phase.kind === "terminal" || !phase.retryable || unsure ? "" : undefined} onClick={finish}>{t("ai.login.close")}</Button>}
          {stoppable && <Button variant="secondary" data-autofocus={phase.kind === "starting" ? "" : undefined} onClick={() => void cancel()}>{t("ai.login.cancel")}</Button>}
        </div>
      </div>
    </Dialog>
  );
}
