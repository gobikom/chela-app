import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { aiStatus, canManageKeys, removeKey, saveKey, testService, type AiStatus, type KeyProblem, type KeyProvider, type Refusal, type ServiceState, type TestResult } from "../bridge/ai-services";
import type { Provider } from "../protocol";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";

/** The live parts of Settings › AI services (#469): status pills, the write-only key field and Test. Desktop (macOS) only. */

type PillTone = "ok" | "warn" | "neutral";
const STATE_TONE: Record<ServiceState, PillTone> = { signed_in: "ok", key_saved: "ok", needs_sign_in: "warn", set_outside: "neutral", not_set_up: "neutral", unknown: "neutral" };
const STATE_TEXT: Record<ServiceState, string> = {
  signed_in: "ai.status.signed_in",
  needs_sign_in: "ai.status.needs_sign_in",
  key_saved: "ai.status.key_saved",
  set_outside: "ai.status.set_outside",
  not_set_up: "ai.status.not_set_up",
  unknown: "ai.status.unknown",
};

export type TestLine = { kind: "running" } | { kind: "done"; result: TestResult | Refusal };

export type Live = {
  status: AiStatus;
  notice: KeyProblem | null;
  /** The service being tested right now, if any (the host runs one at a time). */
  testing: Provider | null;
  lines: Partial<Record<Provider, TestLine>>;
  /** What the pill says: a saved key and chela's report win; a chela too old to report leaves only what this app knows. */
  state: (provider: Provider) => ServiceState | "not_checkable";
  save: (provider: KeyProvider, key: string) => Promise<boolean>;
  remove: (provider: KeyProvider) => Promise<boolean>;
  test: (provider: Provider, model: string) => Promise<void>;
};

/** The host's status, refreshed when the tab opens and after Save, Remove and Test. `null` until it answers, and on every page without keys (web, CLI, Linux, Windows): those render today's screen. */
export function useAiLive(): Live | null {
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [notice, setNotice] = useState<KeyProblem | null>(null);
  const [testing, setTesting] = useState<Provider | null>(null);
  const [lines, setLines] = useState<Partial<Record<Provider, TestLine>>>({});
  const latest = useRef(0);
  const alive = useRef(true);
  /** Counts the saves and removes of each service. A Test that started under an older count describes a key that is gone. */
  const credential = useRef<Partial<Record<Provider, number>>>({});
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    const answer = async (wait: boolean) => {
      const next = await aiStatus(wait);
      // A late answer (an older refresh, or the tab was closed) is dropped.
      if (!alive.current || mine !== latest.current || typeof next === "string") return null;
      setStatus(next);
      return next;
    };
    const first = await answer(false);
    // A Test was holding the live check (this tab may have been opened during it): ask again, and the host answers once it ends.
    if (first !== null && first.checkable && !first.live) await answer(true);
  }, []);
  useEffect(() => {
    if (canManageKeys()) void refresh();
  }, [refresh]);

  /** A key was saved, replaced or removed: an earlier result no longer describes it, so a finished one is cleared and a running one will be dropped. */
  const credentialChanged = useCallback((provider: Provider) => {
    credential.current[provider] = (credential.current[provider] ?? 0) + 1;
    setLines((all) => (all[provider]?.kind === "done" ? { ...all, [provider]: undefined } : all));
  }, []);

  const save = useCallback(async (provider: KeyProvider, key: string) => {
    const result = await saveKey(provider, key);
    if (!alive.current) return false;
    setNotice(result.kind === "refused" ? result.problem : result.kind === "saved" ? null : "keychain_failed");
    if (result.kind !== "saved") return false;
    credentialChanged(provider);
    // Shown at once from the host's own answer (last four only); the status check follows in the background.
    setStatus((s) => (s === null ? s : { ...s, saved: { ...s.saved, [provider]: result.last4 } }));
    void refresh();
    return true;
  }, [refresh, credentialChanged]);
  const remove = useCallback(async (provider: KeyProvider) => {
    const result = await removeKey(provider);
    if (!alive.current) return false;
    setNotice(result.kind === "refused" ? result.problem : result.kind === "removed" ? null : "keychain_failed");
    if (result.kind !== "removed") return false;
    credentialChanged(provider);
    setStatus((s) => {
      if (s === null) return s;
      const saved = { ...s.saved };
      delete saved[provider];
      return { ...s, saved };
    });
    void refresh();
    return true;
  }, [refresh, credentialChanged]);
  const test = useCallback(async (provider: Provider, model: string) => {
    setTesting(provider);
    setLines((all) => ({ ...all, [provider]: { kind: "running" } }));
    const started = credential.current[provider] ?? 0;
    const out = await testService(model);
    if (!alive.current) return;
    setTesting(null);
    // The key was saved, replaced or removed while the host ran this: the result is about the old one and is not shown.
    const stale = (credential.current[provider] ?? 0) !== started;
    setLines((all) => ({ ...all, [provider]: stale ? undefined : { kind: "done", result: out.kind === "tested" ? out.result : out.kind } }));
    await refresh();
  }, [refresh]);

  if (status === null || !status.keys) return null;
  const state = (provider: Provider): ServiceState | "not_checkable" => {
    if (provider === "claude_code") return "not_checkable";
    if (provider in status.saved) return "key_saved";
    return status.checkable ? (status.services[provider] ?? "unknown") : "not_checkable";
  };
  return { status, notice, testing, lines, state, save, remove, test };
}

/** A status pill: a Badge, not a button. */
export function StatusPill({ state }: { state: ServiceState | "not_checkable" }) {
  const { t } = useTranslation();
  if (state === "not_checkable") return <Badge>{t("ai.status.not_checkable")}</Badge>;
  return <Badge tone={STATE_TONE[state]}>{t(STATE_TEXT[state])}</Badge>;
}

const FAIL: Record<TestResult | Refusal, string> = {
  works: "ai.test.works",
  key_rejected: "ai.test.fail.key_rejected",
  not_signed_in: "ai.test.fail.not_signed_in",
  unreachable: "ai.test.fail.unreachable",
  credential_unreadable: "ai.test.fail.credential_unreadable",
  service_error: "ai.test.fail.service_error",
  service_rejected: "ai.test.fail.service_rejected",
  model_not_testable: "ai.test.fail.model_not_testable",
  timeout: "ai.test.fail.timeout",
  not_run: "ai.test.fail.not_run",
  busy: "ai.test.busy",
  unavailable: "ai.test.fail.not_run",
  unsupported: "ai.test.fail.not_run",
  failed: "ai.test.fail.not_run",
};

type TestProps = { provider: Provider; live: Live; model: string | null; hasKey: boolean };

/** Why Test cannot run now: a visible fixed reason, never a hidden one. */
function reasonOf({ model, hasKey }: TestProps): string | null {
  return model === null ? "ai.test.no_model" : !hasKey ? "ai.test.no_key" : null;
}

/** The Test button. `aria-disabled` (not `disabled`) keeps it focusable; the reason is in the line, linked by `describedBy`. */
export function TestButton({ describedBy, name, ...props }: TestProps & { describedBy: string; name: string }) {
  const { t } = useTranslation();
  const blocked = reasonOf(props) !== null || props.live.testing !== null;
  return (
    <Button variant="secondary" size="sm" aria-disabled={blocked || undefined} aria-describedby={describedBy}
      onClick={() => { if (!blocked && props.model !== null) void props.live.test(props.provider, props.model); }}>
      {t("ai.test.button")}{" "}<span className="sr-only">{name}</span>
    </Button>
  );
}

/** The result line. Always mounted, so a screen reader hears the result (or the reason) when it is filled in. */
export function TestResultLine({ id, ...props }: TestProps & { id: string }) {
  const { t } = useTranslation();
  const line = props.live.lines[props.provider];
  const reason = reasonOf(props);
  const text = line === undefined ? (reason === null ? "" : t(reason)) : line.kind === "running" ? t("ai.test.running") : t(FAIL[line.result]);
  const tone = line?.kind === "done" ? (line.result === "works" ? "text-ok" : "text-bad") : "text-muted";
  return <p id={id} role="status" className={`m-0 text-13 empty:sr-only ${tone}`}>{text}</p>;
}

/**
 * The write-only key field (or, once saved, the mask with Replace and Remove). The typed key lives in this input's state
 * only until the host answers; it is cleared whatever the answer, and never shown again: a saved key is `••••••••` and its
 * last four characters.
 */
export function KeyField({ provider, name, saved, last4, live }: { provider: KeyProvider; name: string; saved: boolean; last4: string | null; live: Live }) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  // Where focus goes once that control exists (the control it came from is gone after Save, Replace or Remove).
  const [want, setWant] = useState<"field" | "replace" | null>(null);
  const noteId = useId();
  const entering = !saved || replacing;
  useEffect(() => {
    if (want === null) return;
    const target = want === "field" ? input.current : replace.current;
    if (target === null) return;
    target.focus();
    setWant(null);
  }, [want, entering]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || value === "") return;
    setBusy(true);
    // The input is emptied before anything is awaited: the key is never kept in the page while the host works, or after.
    const key = value;
    setValue("");
    const ok = await live.save(provider, key).catch(() => false);
    setWant(ok ? "replace" : "field");
    setBusy(false);
    if (ok) setReplacing(false);
  };

  if (!entering) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <code className="font-mono text-13 text-fg" dir="ltr">
          <span aria-hidden="true">••••••••{last4 ?? ""}</span>
          <span className="sr-only">{last4 === null ? t("ai.key.masked_short") : t("ai.key.masked", { last4 })}</span>
        </code>
        <Button ref={replace} variant="secondary" size="sm" onClick={() => { setWant("field"); setReplacing(true); }}>
          {t("ai.key.replace")}{" "}<span className="sr-only">{name}</span>
        </Button>
        <Button variant="danger" size="sm" onClick={() => { void live.remove(provider).then((ok) => { if (ok) setWant("field"); }); }}>
          {t("ai.key.remove")}{" "}<span className="sr-only">{name}</span>
        </Button>
      </div>
    );
  }
  return (
    <form className="flex flex-col gap-2" onSubmit={(event) => { void submit(event); }}>
      <div className="flex flex-wrap items-center gap-2">
        <Field ref={input} type="password" size="sm" name={`api-key-${provider}`} autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          aria-label={t("ai.key.label", { service: name })} aria-describedby={noteId} placeholder={t("ai.key.placeholder")}
          value={value} onChange={(event) => setValue(event.target.value)} className="min-w-[180px] flex-1" />
        <Button type="submit" variant="primary" size="sm" aria-disabled={busy || value === "" || undefined}>{t("ai.key.save")}</Button>
        {replacing && <Button variant="ghost" size="sm" onClick={() => { setValue(""); setWant("replace"); setReplacing(false); }}>{t("ai.key.cancel")}</Button>}
      </div>
      <p id={noteId} className="m-0 text-13 text-muted">{t("ai.key.keychain_note")}</p>
    </form>
  );
}
