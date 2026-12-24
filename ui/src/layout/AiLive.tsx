import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { aiStatus, canManageKeys, keyMark, listModels, removeKey, saveKey, setModel as sendModel, testService, type AiStatus, type KeyProblem, type KeyProvider, type ModelProblem, type ModelProvider, type Refusal, type ServiceState, type TestResult } from "../bridge/ai-services";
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

/** `model`: the model id that was tested; a line is shown only under that model's own row. `mark`: which key the result is about (see `KeyMark`); `null` for a refusal, which describes no key. */
export type TestLine = { kind: "running"; model: string } | { kind: "done"; model: string; result: TestResult | Refusal; mark: string | null };
/** How a model change ended: it is in the menu now, it already was (the config offers it), or why not. */
export type ModelOutcome = "saved" | "configured" | ModelProblem;

/**
 * What a card's Add a model list is: waiting for the host, or the host's answer. `models` is `null` when the host did not answer at all
 * (the card then shows the built-in suggestions from the status).
 */
export type ListState = { kind: "loading" } | { kind: "live" | "bundled"; models: string[] | null };

export type Live = {
  status: AiStatus;
  notice: KeyProblem | null;
  /** The service being tested right now, if any (the host runs one at a time). */
  testing: Provider | null;
  /** A status read is in flight: it holds the host's one probe slot, so a Test pressed now would be refused as busy. Test waits for it to settle. */
  refreshing: boolean;
  /** What each service's Test said, only while it still describes the current key: a result about a key that was replaced, removed or edited elsewhere is not here. */
  lines: Partial<Record<Provider, TestLine>>;
  /** What the pill says: a saved key and chela's report win; a chela too old to report leaves only what this app knows. */
  state: (provider: Provider) => ServiceState | "not_checkable";
  save: (provider: KeyProvider, key: string) => Promise<boolean>;
  remove: (provider: KeyProvider) => Promise<boolean>;
  test: (provider: Provider, model: string) => Promise<void>;
  /** Turns one model of a service's list on or off in the model menu (#486). `true`: the host saved it. */
  setModel: (provider: ModelProvider, id: string, on: boolean) => Promise<ModelOutcome>;
  /** Why the last change was refused, per card, until that card's next try or edit. */
  modelNotice: Partial<Record<ModelProvider, ModelProblem>>;
  clearModelNotice: (provider: ModelProvider) => void;
  /** The list each card offers (#491). A card asks once per page visit; the host keeps the answer for the app session. */
  lists: Partial<Record<ModelProvider, ListState>>;
  loadList: (provider: ModelProvider) => Promise<void>;
  /** The models being saved right now: one request per id, others stay usable. */
  savingModels: ReadonlySet<string>;
};

/** The host's status, refreshed when the tab opens and after Save, Remove and Test. `null` until it answers, and on every page without keys (web, CLI, Linux, Windows): those render today's screen. */
export function useAiLive(): Live | null {
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [notice, setNotice] = useState<KeyProblem | null>(null);
  const [testing, setTesting] = useState<Provider | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const inflight = useRef(0);
  // The service states of the last LIVE status. A status that is not live (a probe holds the slot) reports every unsaved service as
  // Unknown: that is "not asked", not "signed out", so it never replaces a state that is known.
  const lastLive = useRef<AiStatus["services"] | null>(null);
  const [modelNotice, setModelNotice] = useState<Partial<Record<ModelProvider, ModelProblem>>>({});
  const [lists, setLists] = useState<Partial<Record<ModelProvider, ListState>>>({});
  const asked = useRef(new Set<ModelProvider>());
  const [savingModels, setSavingModels] = useState<ReadonlySet<string>>(new Set());
  const pending = useRef(new Set<string>());
  const [lines, setLines] = useState<Partial<Record<Provider, TestLine>>>({});
  const latest = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    inflight.current += 1;
    setRefreshing(true);
    const answer = async (wait: boolean) => {
      const next = await aiStatus(wait);
      // A late answer (an older refresh, or the tab was closed) is dropped.
      if (!alive.current || mine !== latest.current || typeof next === "string") return null;
      if (next.live && next.checkable) lastLive.current = next.services;
      const keep = !next.live && next.checkable && lastLive.current !== null;
      setStatus(keep ? { ...next, services: lastLive.current! } : next);
      return next;
    };
    let next = await answer(false);
    // A Test was holding the live check (this tab may have been opened during it): keep asking while the answer is not
    // live. Each ask is held by the host until the Test ends, so this waits on the event, not on a timer; a quick
    // answer (the host is shutting down) is paced so it cannot spin.
    while (next !== null && next.checkable && !next.live) {
      const began = Date.now();
      next = await answer(true);
      if (Date.now() - began < 500) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    inflight.current -= 1;
    if (alive.current && inflight.current === 0) setRefreshing(false);
  }, []);
  useEffect(() => {
    if (canManageKeys()) void refresh();
  }, [refresh]);

  const save = useCallback(async (provider: KeyProvider, key: string) => {
    const result = await saveKey(provider, key);
    if (!alive.current) return false;
    setNotice(result.kind === "refused" ? result.problem : result.kind === "saved" ? null : "store_failed");
    if (result.kind !== "saved") return false;
    // Shown at once from the host's own answer (last four only); the status check follows in the background.
    setStatus((s) => (s === null ? s : { ...s, saved: { ...s.saved, [provider]: result.last4 } }));
    void refresh();
    return true;
  }, [refresh]);
  const remove = useCallback(async (provider: KeyProvider) => {
    const result = await removeKey(provider);
    if (!alive.current) return false;
    setNotice(result.kind === "refused" ? result.problem : result.kind === "removed" ? null : "store_failed");
    if (result.kind !== "removed") return false;
    setStatus((s) => {
      if (s === null) return s;
      const saved = { ...s.saved };
      delete saved[provider];
      // OpenCode's Add and Test stop at once; the status that follows says whether a key in the environment still allows them.
      const row = provider === "opencode" ? s.models.opencode : undefined;
      return { ...s, saved, models: row === undefined ? s.models : { ...s.models, opencode: { ...row, keyPresent: false } } };
    });
    void refresh();
    return true;
  }, [refresh]);
  const loadList = useCallback(async (provider: ModelProvider) => {
    // At most once per provider while this tab is open. The host keeps a good answer for the app session and asks again after a failed one.
    if (asked.current.has(provider)) return;
    asked.current.add(provider);
    setLists((all) => ({ ...all, [provider]: { kind: "loading" } }));
    const out = await listModels(provider);
    if (!alive.current) return;
    setLists((all) => ({ ...all, [provider]: out.kind === "list" ? { kind: out.source, models: out.models } : { kind: "bundled", models: null } }));
  }, []);
  const clearModelNotice = useCallback((provider: ModelProvider) => setModelNotice((all) => {
    if (all[provider] === undefined) return all;
    const next = { ...all };
    delete next[provider];
    return next;
  }), []);
  const setModel = useCallback(async (provider: ModelProvider, id: string, on: boolean) => {
    // One request per model at a time: a second activation of the same switch is ignored until the host answers.
    if (pending.current.has(id)) return "not_saved";
    pending.current.add(id);
    setSavingModels(new Set(pending.current));
    clearModelNotice(provider);
    const result = await sendModel(provider, id, on);
    pending.current.delete(id);
    if (!alive.current) return "not_saved";
    setSavingModels(new Set(pending.current));
    if (result.kind !== "saved") {
      const problem = result.kind === "refused" ? result.problem : "not_saved";
      setModelNotice((all) => ({ ...all, [provider]: problem }));
      return problem;
    }
    // Already the config's own model: the host wrote nothing, so the card's switches do not change.
    if (result.configured === true) return "configured";
    // Keep the provider's row (the key answer, the list) and change only this model's membership, from the
    // host's answer about this id. Merged by id, so a late answer for one switch cannot roll back another.
    const isOn = result.added.includes(id);
    setStatus((s) => {
      const row = s?.models[provider];
      if (s === null || row === undefined) return s;
      const added = isOn ? (row.added.includes(id) ? row.added : [...row.added, id]) : row.added.filter((known) => known !== id);
      return { ...s, models: { ...s.models, [provider]: { ...row, added } } };
    });
    void refresh();
    return "saved";
  }, [refresh, clearModelNotice]);
  const test = useCallback(async (provider: Provider, model: string) => {
    setTesting(provider);
    setLines((all) => ({ ...all, [provider]: { kind: "running", model } }));
    const out = await testService(model);
    if (!alive.current) return;
    setTesting(null);
    setLines((all) => ({ ...all, [provider]: { kind: "done", model, result: out.kind === "tested" ? out.result : out.kind, mark: out.kind === "tested" ? out.mark : null } }));
    await refresh();
  }, [refresh]);

  if (status === null || !status.keys) return null;
  const current: Partial<Record<Provider, TestLine>> = {};
  for (const [name, line] of Object.entries(lines) as [Provider, TestLine | undefined][]) {
    if (line !== undefined && (line.kind === "running" || line.mark === null || line.mark === keyMark(status.saved, name))) current[name] = line;
  }
  const state = (provider: Provider): ServiceState | "not_checkable" => {
    if (provider === "claude_code") return "not_checkable";
    if (provider in status.saved) return "key_saved";
    return status.checkable ? (status.services[provider] ?? "unknown") : "not_checkable";
  };
  return { status, notice, testing, refreshing, lines: current, state, save, remove, test, setModel, modelNotice, clearModelNotice, lists, loadList, savingModels };
}

/** A status pill: a Badge, not a button. */
export function StatusPill({ state }: { state: ServiceState | "not_checkable" }) {
  const { t } = useTranslation();
  if (state === "not_checkable") return <Badge>{t("ai.status.not_checkable")}</Badge>;
  return <Badge tone={STATE_TONE[state]}>{t(STATE_TEXT[state])}</Badge>;
}

export const FAIL: Record<TestResult | Refusal, string> = {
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
  const blocked = reasonOf(props) !== null || props.live.testing !== null || props.live.refreshing;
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
  // A result belongs to the model it tested: once that model is gone, or the target changed, it is not shown.
  const recorded = props.live.lines[props.provider];
  const line = recorded !== undefined && recorded.model === props.model ? recorded : undefined;
  const reason = reasonOf(props);
  const text = line === undefined ? (reason === null ? "" : t(reason)) : line.kind === "running" ? t("ai.test.running") : t(FAIL[line.result]);
  const tone = line?.kind === "done" ? (line.result === "works" ? "text-ok" : "text-bad") : "text-muted";
  // The id the line is about, as text (React escapes it); it is shown for a result and while testing, never for a reason.
  return (
    <p id={id} role="status" className={`m-0 text-13 empty:sr-only ${tone}`}>
      {text}
      {line !== undefined && <>{" "}<code className="font-mono [overflow-wrap:anywhere]" dir="ltr" data-tested-model>{line.model}</code></>}
    </p>
  );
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
      <p id={noteId} className="m-0 text-13 text-muted">{t("ai.key.storage_note")}</p>
    </form>
  );
}
