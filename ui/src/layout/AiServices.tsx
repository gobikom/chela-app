import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import type { Provider, TurnFailureReason } from "../protocol";
import { CopyCommand } from "../ui/CopyCommand";
import { LOGIN_COMMAND } from "./login-command";
import { useSignIn } from "./SignIn";
import { loginProviderOf } from "../bridge/ai-login";
import { modelLabel, useModelChoice } from "./model-choice";
import { usePreferences } from "./preferences";
import { Select } from "../ui/Select";
import { Badge } from "../ui/Badge";
import { Card } from "../ui/Card";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Icon } from "../ui/icons";
import { PROVIDER_LETTER } from "../ui/ProviderTile";
import { Notice } from "../ui/Notice";
import { KEY_PROVIDERS, MODEL_PROVIDERS, ROW_TEST_PROVIDERS, SIGN_IN_PROVIDERS, MODEL_PREFIX, idProblem, idRule, type IdProblem, type ModelProblem, type KeyProvider, type ModelProvider } from "../bridge/ai-services";
import { MODEL_LIMIT } from "../bridge/management";
import { Switch } from "../ui/Switch";
import { KeyField, StatusPill, TestButton, TestResultLine, useAiLive, type Live } from "./AiLive";


/** The steps line above the command. `chela login codex` and `chela login grok` both print a link and a code (device-code flow); they open no browser. */
const STEPS: Partial<Record<Provider, string>> = { chatgpt: "ai.signin.device_steps", grok: "ai.signin.device_steps" };
const SIGNIN_NOTE: Partial<Record<Provider, string>> = { claude_code: "ai.signin.claude_code" };
const STATUS: Partial<Record<TurnFailureReason, string>> = {
  sign_in_required: "ai.status.sign_in_required",
  usage_limit: "ai.status.usage_limit",
  model_unavailable: "ai.status.model_unavailable",
};
const API_KEY_DOC = "https://github.com/gobikom/chela-app#ai-models";

/** "How to set up an API key": a link, except in the desktop chat window, which denies new windows (then the address is copied instead). */
function ApiKeyLink() {
  const { t } = useTranslation();
  const choice = useModelChoice();
  if (choice.managed) return null;
  return (
    <>
      {" "}
      <a href={API_KEY_DOC} target="_blank" rel="noopener noreferrer"
        className="rounded-md text-accent-t underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        {t("ai.signin.api_key_link")}
      </a>
    </>
  );
}
function ApiKeyCopy() {
  const { t } = useTranslation();
  const choice = useModelChoice();
  if (!choice.managed) return null;
  return (
    <>
      <p className="mb-1 mt-2 text-muted">{t("ai.signin.api_key_copy")}</p>
      <CopyCommand command={API_KEY_DOC} />
    </>
  );
}

export function ServiceRow({ provider, status }: { provider: Provider; status: string | null }) {
  const { t } = useTranslation();
  const name = t(`ai.provider.${provider}`);
  const command = LOGIN_COMMAND[provider];
  return (
    <li className="flex items-start gap-3 px-4 py-3 text-sm">
      <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-raised font-semibold text-muted">
        {PROVIDER_LETTER[provider]}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <p className="font-semibold">{name}</p>
          {status !== null && <p className="text-warn">{t(status)}</p>}
        </div>
        {command === undefined ? (
          <>
            <p className="text-muted">{t(SIGNIN_NOTE[provider] ?? "ai.signin.api_key")}{SIGNIN_NOTE[provider] === undefined && <ApiKeyLink />}</p>
            {SIGNIN_NOTE[provider] === undefined && <ApiKeyCopy />}
          </>
        ) : (
          <>
            <p className="mb-1 text-muted">{t(STEPS[provider] ?? "ai.signin.terminal")}</p>
            <CopyCommand command={command} />
            {provider === "chatgpt" && <p className="mt-2 text-muted">{t("ai.signin.chatgpt_alt")}</p>}
          </>
        )}
      </div>
    </li>
  );
}

/** The services to list: those in the model catalog, else the visible task's own (nothing when it is unknown). */
export function serviceProviders(models: readonly { provider: Provider }[], info: { provider: Provider; model: string | null } | null): Provider[] {
  return models.length > 0
    ? [...new Set(models.map((m) => m.provider))]
    : info === null || (info.provider === "other" && info.model === null) ? [] : [info.provider];
}

type Mark = { text: string; cls: string };
/** v6 `.pv` provider marks (decorative: the name is always next to it). */
const MARK: Record<Provider, Mark> = {
  claude_code: { text: PROVIDER_LETTER.claude_code, cls: "bg-[#d97757] text-[#1a0d06]" },
  chatgpt: { text: PROVIDER_LETTER.chatgpt, cls: "bg-[#f0f0f0] text-[#141414]" },
  grok: { text: PROVIDER_LETTER.grok, cls: "bg-[#e8e8e3] text-[#0c0c0c]" },
  anthropic: { text: PROVIDER_LETTER.anthropic, cls: "border-[1.5px] border-[#d97757] text-[#d97757]" },
  openai: { text: PROVIDER_LETTER.openai, cls: "border-[1.5px] border-text2 text-text2" },
  zai: { text: PROVIDER_LETTER.zai, cls: "border-[1.5px] border-dashed border-muted text-muted" },
  deepseek: { text: PROVIDER_LETTER.deepseek, cls: "border-[1.5px] border-dashed border-muted text-muted" },
  opencode: { text: PROVIDER_LETTER.opencode, cls: "border-[1.5px] border-dashed border-muted text-muted" },
  other: { text: PROVIDER_LETTER.other, cls: "border-[1.5px] border-dashed border-muted text-muted" },
};
const ACCOUNTS: readonly Provider[] = ["claude_code", "chatgpt", "grok"];
/** Billed per token or request, so "pay-per-use" is true. Only providers known to bill this way are listed. */
const PAY_PER_USE: readonly Provider[] = ["anthropic", "openai", "deepseek"];
/** Always shown in the pay-per-use group (the README's two API-key services). */
const API_KEYS: readonly Provider[] = ["anthropic", "openai"];

const isModelProvider = (provider: Provider): provider is ModelProvider => (MODEL_PROVIDERS as readonly string[]).includes(provider);
const signInOnly = (provider: ModelProvider): boolean => SIGN_IN_PROVIDERS.includes(provider);
/**
 * Whether the card's "Add a model" control can be used now: the provider has one and it is ready. OpenCode needs a key (the host's own
 * check), Claude Code none, and Grok and ChatGPT must not be known to be signed out (the status's last live answer says so).
 */
const canAddModels = (provider: Provider, live: Live): boolean =>
  isModelProvider(provider) && live.status.models[provider]?.keyPresent === true && (!signInOnly(provider) || !signedOut(live.state(provider)));
/** Only a positive "not signed in" blocks Grok and ChatGPT: an unknown state (a probe holds the slot, or chela could not tell) never hides a model or its Test. */
const signedOut = (state: ReturnType<Live["state"]>): boolean => state === "needs_sign_in" || state === "not_set_up";
/** A card whose models are tested from each model's own row, so its header has no Test. */
const testsByRow = (provider: Provider): boolean => ROW_TEST_PROVIDERS.includes(provider);
const isKeyProvider = (provider: Provider): provider is KeyProvider => (KEY_PROVIDERS as readonly string[]).includes(provider);

/**
 * One v6 row: mark, name and subtitle, and exactly one status pill. Without the live status (the web page, the CLI page,
 * Linux, Windows, or before the host answers) the pill states only how a service is set up (a fixed label) or that the
 * visible task's last turn failed for this service: never "Verified". With it (macOS desktop) the pill is chela's own
 * report, plus a Test button and a result line. A pill is a Badge, never a button.
 */
function AccountRow({ provider, failed, live, model, children }: { provider: Provider; failed: boolean; live?: Live | null; model?: string | null; children?: ReactNode }) {
  const { t } = useTranslation();
  const mark = MARK[provider] ?? MARK.other;
  const resultId = useId();
  const setup = ACCOUNTS.includes(provider)
    ? provider === "claude_code" ? "ai.chip.claude_code" : "ai.chip.terminal"
    : "ai.chip.outside";
  const state = live?.state(provider);
  const signInNow = useSignIn();
  const signingIn = signInNow.active !== null && signInNow.active === loginProviderOf(provider);
  const hasKey = !isKeyProvider(provider) || state === "key_saved" || state === "set_outside";
  const testable = live != null && live.status.checkable && provider !== "claude_code";
  const keyed = live != null && isKeyProvider(provider);
  // No model in the menu: there is nothing to test, so say so instead of a Test that could never run (#508). Added models get their own Test.
  const rowTests = testsByRow(provider);
  // A model just added shows in the host's own list before the next snapshot offers it: that is not "nothing to test".
  const justAdded = rowTests && isModelProvider(provider) && (live?.status.models[provider]?.added.length ?? 0) > 0;
  const noWay = testable && model == null && !justAdded;
  // The card already says to sign in (its "Add a model" line): a second line about nothing to test would only repeat it (#527).
  const signInLine = live != null && isModelProvider(provider) && live.status.models[provider] !== undefined && !canAddModels(provider, live) && signInOnly(provider);
  return (
    <li className="px-4 py-3 text-sm">
      <div className="flex min-h-[34px] flex-wrap items-center gap-x-3 gap-y-1">
        <span aria-hidden="true" className={`grid h-[34px] w-[34px] shrink-0 place-items-center rounded-md text-sm font-extrabold ${mark.cls}`}>
          {mark.text}
        </span>
        <div className="flex min-w-[150px] flex-1 flex-col leading-[1.4] [overflow-wrap:anywhere] [&:lang(th)]:leading-[1.6]">
          <span className="font-semibold">{t(`ai.provider.${provider}`)}</span>
          <span className="text-13 text-muted">{t(`ai.sub.${provider}`)}</span>
        </div>
        {signingIn ? (
          <Badge tone="accent"><span aria-hidden="true" className="inline-block size-2.5 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" />{t("ai.login.status")}</Badge>
        ) : failed ? (
          <Badge tone="warn"><span aria-hidden="true" className="text-11">✕</span>{t("ai.chip.failed")}</Badge>
        ) : state !== undefined ? (
          <StatusPill state={state} />
        ) : (
          <Badge><span aria-hidden="true" className="text-11">–</span>{t(setup)}</Badge>
        )}
        {testable && !noWay && !rowTests && <TestButton provider={provider} name={t(`ai.provider.${provider}`)} live={live} model={model ?? null} hasKey={hasKey} describedBy={resultId} />}
      </div>
      {(children !== undefined || keyed || testable) && (
        <div className="mt-2.5 flex min-w-0 flex-col gap-2 pl-[46px] text-13 text-text2">
          {children}
          {keyed && <KeyField provider={provider} name={t(`ai.provider.${provider}`)} saved={state === "key_saved"} last4={live.status.saved[provider] ?? null} live={live} />}
          {noWay && !signInLine && <p className="m-0 text-13 text-muted">{t("ai.test.no_way", { service: t(`ai.provider.${provider}`) })}</p>}
          {testable && !noWay && !rowTests && <TestResultLine id={resultId} provider={provider} live={live} model={model ?? null} hasKey={hasKey} />}
        </div>
      )}
    </li>
  );
}

/** The most switches shown at once; the rest are reached by typing in the find field. */
const SHOWN_MAX = 30;
/** Above this many models the find field appears. */
const FIND_FROM = 8;
/** The id the page refused, as the rule it broke and how long it was (never the id itself). */
type BadId = { rule: IdProblem | "invalid_id"; count: number };

/** An id is shown to the person as a fixed placeholder, not translated: it is a format. */
const ID_PLACEHOLDER: Record<ModelProvider, string> = { opencode: "opencode/model-id", claude_code: "agent/model-id", grok: "grok-sub/model-id", chatgpt: "chatgpt-codex/model-id" };

/**
 * "Add by id": a model the list does not show. The page only checks the id's shape (`idRule`) so a typo is caught at once; the host
 * checks again and decides. A model is tested from its own row once it is added, never from here.
 */
function ByIdForm({ provider, live, full, invalid, alertId, onInvalid }: { provider: ModelProvider; live: Live; full: boolean; invalid: boolean; alertId: string | null; onInvalid: (bad: BadId | null) => void }) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  // The id the last answer was about, and what it said: "saved" or "configured" (the config already offers it).
  const [done, setDone] = useState<{ id: string; kind: "saved" | "configured" } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  // What the field holds now, for an answer that arrives after the person typed something else.
  const current = useRef("");
  const ids = { field: useId(), hint: useId(), result: useId(), noTest: useId() };
  const id = value.trim();
  const text = done !== null ? t(done.kind === "configured" ? "ai.models.configured_line" : "ai.models.added_line", { model: modelLabel(done.id) }) : "";

  const edit = (next: string) => {
    current.current = next;
    setValue(next);
    setDone(null);
    if (invalid) onInvalid(null);
    live.clearModelNotice(provider);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (id === "" || pending || full) return;
    if (!idRule(provider, id)) {
      // Only the rule and a count are kept: the id itself is never shown again or logged. `//` and `..` have their own line; the general line is only for the host's refusals.
      const bad = idProblem(provider, id);
      onInvalid(bad === null ? { rule: "invalid_id", count: id.length } : bad);
      return;
    }
    // Where focus was when the person added: the answer may only put focus back if it is still there.
    const startedFrom = document.activeElement;
    setPending(true);
    const out = await live.setModel(provider, id, true);
    setPending(false);
    // The answer is about the id that was sent. The field is cleared only if it still holds that id, and a refusal of the id
    // is not shown against a newer draft.
    const same = current.current.trim() === id;
    if (out === "saved" || out === "configured") {
      // The confirmation is shown only while the field still holds that id, so it never hides a newer draft's Test result.
      if (same) { setDone({ id, kind: out }); current.current = ""; setValue(""); }
    } else if (out === "invalid_id" && !same) {
      live.clearModelNotice(provider);
    }
    // Focus returns to the field only if it has not moved since Add: never pulled from wherever the person went, even inside the form.
    const now = document.activeElement;
    if (now === startedFrom || now === document.body) input.current?.focus();
  };
  return (
    <form ref={form} className="flex flex-col gap-2" onSubmit={(event) => { void submit(event); }}>
      <label htmlFor={ids.field} className="text-13 text-fg">{t("ai.models.by_id")}</label>
      <div className="flex flex-wrap items-center gap-2">
        <Field ref={input} id={ids.field} size="sm" dir="ltr" name={`model-id-${provider}`} autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          placeholder={ID_PLACEHOLDER[provider]} aria-invalid={invalid || undefined}
          aria-describedby={[ids.hint, ids.result, provider === "claude_code" ? ids.noTest : null, invalid ? alertId : null].filter(Boolean).join(" ")}
          value={value} className="min-w-[180px] flex-1" onChange={(event) => edit(event.target.value)} />
        <Button type="submit" variant="primary" size="sm" aria-disabled={id === "" || pending || full || undefined}>{t("ai.models.add_id")}</Button>
      </div>
      <p id={ids.hint} className="m-0 text-13 text-muted">{t(`ai.models.id_hint.${provider}`)}</p>
      <p id={ids.result} role="status" className="m-0 text-13 text-muted [overflow-wrap:anywhere] empty:sr-only">{text}</p>
      {provider === "claude_code" && <p id={ids.noTest} className="m-0 text-13 text-muted">{t("ai.models.no_test_claude_code")}</p>}
    </form>
  );
}

/**
 * One model of a card: its switch (or name) and, for a service whose models are tested one by one, its own Test button with a result
 * line under it. Test is only for a model that is in the menu (`testable`; the host refuses any other). The button's name holds the
 * model id, so every Test is unique; the result line names the id as a code span and is announced only for the row just tested.
 */
function ModelRow({ provider, live, id, testable = true, children }: { provider: ModelProvider; live: Live; id: string; testable?: boolean; children: ReactNode }) {
  const result = useId();
  const inMenu = testsByRow(provider) && testable;
  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        {children}
        {inMenu && live.status.checkable && <TestButton provider={provider} name={id} live={live} model={id} hasKey describedBy={result} />}
      </div>
      {/* A model that is not in the menu has no result: one that left it keeps none. */}
      {inMenu && <TestResultLine id={result} provider={provider} live={live} model={id} hasKey />}
    </div>
  );
}

/**
 * The models of a card (#486, #491) on the OpenCode, Claude Code, Grok and ChatGPT cards. For OpenCode, Grok and ChatGPT the models that are
 * in the menu are always-visible rows (a switch to turn one off, or just its name when the config owns it) each with its own Test; the
 * folded "Add a model" holds only what can still be turned on: the suggestions, a find field, Add by id and the hint. Claude Code has no
 * Test, so all its switches are in the fold. Switches apply at once (a Switch, not a checkbox beside a Save). OpenCode needs a key (the
 * host's own check); Grok and ChatGPT only refuse a known signed-out state; without what is needed there is only a line that says so.
 * Only where the live status exists.
 */
function AddModels({ provider, live }: { provider: ModelProvider; live: Live }) {
  const { t } = useTranslation();
  const choice = useModelChoice();
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");
  const [badId, setBadId] = useState<BadId | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // A switch moves between the visible rows (on) and the folded list (off) when it is turned on or off, so the element the person
  // pressed may be gone once the host answers. Focus is put back only then, and only if it is still where the press left it (or lost):
  // on the same model's switch in its new place, else the next row's switch, else the "Add a model" button. Never after that.
  const refocus = useRef<{ id: string; el: HTMLElement; neighbors: string[]; settled: boolean } | null>(null);
  const [, settle] = useState(0);
  const addButton = useRef<HTMLButtonElement>(null);
  const body = useId();
  const hint = useId();
  const findId = useId();
  const alertId = useId();
  const row = live.status.models[provider];
  useEffect(() => {
    const want = refocus.current;
    if (want === null || !want.settled || root.current === null) return;
    refocus.current = null;
    const active = document.activeElement;
    if (active !== want.el && active !== document.body && active !== null) return;
    if (want.el.isConnected) { if (active !== want.el) want.el.focus(); return; }
    const switches = [...root.current.querySelectorAll<HTMLElement>("[data-model-switch]")];
    const target = [want.id, ...want.neighbors].map((id) => switches.find((el) => el.dataset.modelSwitch === id)).find((el) => el !== undefined) ?? addButton.current;
    target?.focus();
  });
  if (row === undefined) return null;
  const service = t(`ai.provider.${provider}`);
  // The host's own key check (saved or in its environment): not chela's status, which can be busy or fail.
  if (!canAddModels(provider, live)) return <p className="m-0 text-muted">{t(signInOnly(provider) ? "ai.models.need_signin" : "ai.models.need_key", { service })}</p>;
  const full = choice.models.length >= MODEL_LIMIT;
  const mine = live.modelNotice[provider] ?? null;
  const problem: IdProblem | "invalid_id" | ModelProblem | null = badId?.rule ?? mine;
  // Claude Code has no list to fetch: its suggestions come with the status. OpenCode asks the host when the panel opens.
  const state = provider === "opencode" ? live.lists.opencode ?? { kind: "loading" as const } : null;
  const listed = state === null ? row.addable : state.kind === "loading" ? [] : state.models ?? row.addable;
  const byRow = testsByRow(provider);
  // A service whose models are tested one by one shows the ones in the menu as rows, always (each with its own Test); the folded
  // "Add a model" holds only what can still be turned on. Models the config offers are rows without a switch (the host leaves them
  // out of its lists; a stale list may not).
  const ownedIds = byRow ? choice.models.filter((m) => m.provider === provider && !row.added.includes(m.id)).map((m) => m.id) : [];
  const rowIds = byRow ? row.added : [];
  // The ones that are on come first (in the order they were added), then the list in the host's order. An id that is on but not
  // listed (added by id, or no longer offered) stays, so it can be turned off.
  const all = [...row.added, ...listed.filter((id) => !row.added.includes(id) && !ownedIds.includes(id))];
  // Find, its count and "No model matches" are about the folded list only: the rows above it are always shown.
  const foldedAll = all.filter((id) => !rowIds.includes(id));
  const query = foldedAll.length > FIND_FROM ? find.trim().toLowerCase() : "";
  const matching = query === "" ? foldedAll : foldedAll.filter((id) => id.toLowerCase().includes(query));
  const folded = matching.slice(0, SHOWN_MAX);
  const status = state?.kind === "loading" ? t("ai.models.loading", { service }) : state?.kind === "bundled" ? t("ai.models.fallback", { service }) : "";
  // A pending switch is aria-disabled, not disabled, so focus stays where it is; the guard stops a second activation.
  const toggle = (id: string, on: boolean, zone: "rows" | "folded") => (
    <Switch size="sm" label={<span className="[overflow-wrap:anywhere]">{modelLabel(id)}</span>} description={<span className="[overflow-wrap:anywhere]">{id}</span>} checked={on}
      data-model-switch={id} data-zone={zone}
      className={`min-w-0 flex-1 ${live.savingModels.has(id) ? "opacity-60" : ""}`} aria-disabled={live.savingModels.has(id) || undefined} disabled={!on && full}
      onChange={(next) => {
        if (live.savingModels.has(id)) return;
        // Only a press on this very switch is followed by a focus move; one made elsewhere (a Test, the field) is left alone.
        const el = document.activeElement;
        const mine = el instanceof HTMLElement && el.dataset.modelSwitch === id ? el : null;
        const at = rowIds.indexOf(id);
        const near = zone === "rows" ? [...rowIds.slice(at + 1), ...rowIds.slice(0, at).reverse()] : [];
        const want = mine === null ? null : { id, el: mine, neighbors: near, settled: false };
        refocus.current = want;
        // Settled when the host has answered, whatever it said (saved or refused): the focus decision is made once, then dropped.
        void live.setModel(provider, id, next).then(() => { if (want !== null) { want.settled = true; if (refocus.current === want) settle((n) => n + 1); } });
      }} />
  );
  return (
    <div ref={root} className="flex flex-col gap-2">
      {(ownedIds.length > 0 || rowIds.length > 0) && (
        <div className="flex flex-col gap-1">
          {ownedIds.map((id) => (
            <ModelRow key={id} provider={provider} live={live} id={id}>
              {/* Where a switch sits on the other rows: names share one left edge (#527). */}
              <span aria-hidden="true" className="w-9 shrink-0" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm text-fg [overflow-wrap:anywhere]">{modelLabel(id)}</span>
                <span className="text-13 text-muted [overflow-wrap:anywhere]">{id}</span>
              </span>
            </ModelRow>
          ))}
          {rowIds.map((id) => <ModelRow key={id} provider={provider} live={live} id={id}>{toggle(id, true, "rows")}</ModelRow>)}
        </div>
      )}
      <div>
        <Button ref={addButton} variant="secondary" size="sm" aria-expanded={open} aria-controls={body}
          onClick={() => { if (!open && provider === "opencode") void live.loadList("opencode"); setOpen(!open); }}>
          {t("ai.models.add")}<span className="sr-only"> {service}</span>
          <span aria-hidden="true" className={`inline-flex ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={14} /></span>
        </Button>
      </div>
      <div id={body} hidden={!open} className="flex flex-col gap-2">
        {open && (
          <>
            {(folded.length > 0 || state?.kind === "loading") && <p id={hint} className="m-0 text-13 text-muted">{provider === "claude_code" ? t("ai.models.hint_claude_code") : t("ai.models.hint", { service })}</p>}
            {provider === "opencode" && <p role="status" className="m-0 text-13 text-muted empty:sr-only">{status}</p>}
            {foldedAll.length > FIND_FROM && (
              <div className="flex flex-col gap-1">
                <label htmlFor={findId} className="text-13 text-fg">{t("ai.models.find")}</label>
                <Field id={findId} type="search" size="sm" dir="ltr" autoComplete="off" spellCheck={false} value={find} className="min-w-[180px] flex-1" onChange={(event) => setFind(event.target.value)} />
              </div>
            )}
            {folded.length > 0 && (
              <div role="group" aria-label={t("ai.models.add")} aria-describedby={hint} className="flex flex-col gap-1">
                {folded.map((id) => <ModelRow key={id} provider={provider} live={live} id={id} testable={false}>{toggle(id, row.added.includes(id), "folded")}</ModelRow>)}
              </div>
            )}
            {matching.length > SHOWN_MAX && <p className="m-0 text-13 text-muted">{t("ai.models.more", { shown: SHOWN_MAX, total: matching.length })}</p>}
            {foldedAll.length > 0 && <p role="status" className="m-0 text-13 text-muted empty:sr-only">{matching.length === 0 ? t("ai.models.no_match") : null}</p>}
            {full && <p className="m-0 text-13 text-muted">{t("ai.models.full", { max: MODEL_LIMIT })}</p>}
            <ByIdForm provider={provider} live={live} full={full} invalid={badId !== null || mine === "invalid_id"} alertId={problem === null ? null : alertId} onInvalid={setBadId} />
          </>
        )}
      </div>
      {problem !== null && <Notice id={alertId} tone="warn" role="alert">{t(`ai.models.problem.${problem}`, { max: MODEL_LIMIT, prefix: MODEL_PREFIX[provider], count: badId?.count ?? 0 })}</Notice>}
    </div>
  );
}

/** A copy-only sign-in command with the steps that the real CLI follows (a link and a device code; it opens no browser). */
function DeviceSteps({ command }: { command: string }) {
  const { t } = useTranslation();
  return (
    <>
      <p>{t("ai.signin.device_steps")}</p>
      <div><CopyCommand command={command} /></div>
    </>
  );
}

/**
 * The Terminal how-to of a subscription card. Once the account is signed in it is only needed to sign in again, so it sits
 * closed behind a secondary button of that name (`aria-expanded`), the same control look as the Test button beside it.
 */
function SignInSteps({ signedIn, children }: { signedIn: boolean; children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const body = useId();
  if (!signedIn) return <>{children}</>;
  return (
    <>
      <div>
        <Button variant="secondary" size="sm" aria-expanded={open} aria-controls={body} onClick={() => setOpen(!open)}>
          {t("ai.signin.again")}
          <span aria-hidden="true" className={`inline-flex ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={14} /></span>
        </Button>
      </div>
      <div id={body} hidden={!open} className="flex flex-col gap-2">{open && children}</div>
    </>
  );
}

/**
 * A subscription row's sign-in (#434). Where the app can sign in itself (desktop, a chela with `login --json`) it is one Sign in button that opens the
 * dialog; the Terminal command lives behind the dialog's "Use Terminal instead". Elsewhere it is today's Terminal how-to (`SignInSteps`).
 */
function SubscriptionSignIn({ provider, signedIn, children }: { provider: "chatgpt" | "grok"; signedIn: boolean; children: ReactNode }) {
  const { t } = useTranslation();
  const signIn = useSignIn();
  const ask = signIn.ensure;
  useEffect(() => ask(), [ask]);
  // The host has not said yet whether the app can sign in: a neutral line, not the Terminal steps that the Sign in button would replace (#543). A plain line, not a status region: two rows show it at once and a screen reader should not read it twice.
  if (signIn.pending) return <p className="m-0 text-13 text-muted">{t("ai.signin.checking")}</p>;
  if (!signIn.available(provider)) return <SignInSteps signedIn={signedIn}>{children}</SignInSteps>;
  const busy = signIn.active !== null;
  return (
    <>
      <div>
        <Button variant="secondary" size="sm" aria-disabled={busy || undefined} onClick={(e) => { if (!busy) signIn.open(provider, { source: "settings", opener: e.currentTarget }); }}>
          {t(signedIn ? "ai.signin.again" : "ai.login.button")}{" "}
          <span className="sr-only">{t(`ai.provider.${provider}`)}</span>
        </Button>
      </div>
      {signIn.cancelledFor === provider && <p role="status" className="m-0 text-13 text-muted">{t("ai.login.cancelled")}</p>}
    </>
  );
}

/** "Model for new tasks" as a select (v6 Defaults). Only where the bridge offers models; nothing here is live status. */
function ModelDefault() {
  const { t } = useTranslation();
  const choice = useModelChoice();
  const preferences = usePreferences();
  const id = useId();
  const hint = `${id}-hint`;
  const label = (m: { id: string; provider: Provider }) => {
    const text = t("ai.model_value", { model: modelLabel(m.id), service: t(`ai.provider.${m.provider}`) });
    return m.id === choice.defaultModel ? t("ai.option_default", { label: text }) : text;
  };
  return (
    <section className="flex flex-col gap-2">
      <h2 className="lbl">{t("ai.group.defaults")}</h2>
      <Card variant="list">
        <div className="flex min-h-[58px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
          <div className="flex min-w-[150px] flex-1 flex-col">
            <label htmlFor={id}>{t("ai.new_tasks")}</label>
            <span id={hint} className="text-13 text-muted">{t(choice.canChoose ? "ai.new_tasks_hint" : "ai.model_single")}</span>
          </div>
          {choice.canChoose ? (
            <Select
              id={id}
              data-pref-control="model"
              aria-describedby={hint}
              value={choice.selected?.id ?? ""}
              onChange={(event) => {
                choice.select(event.target.value);
                preferences?.change({ model: event.target.value });
              }}
              wrapperClassName="min-w-[300px]">
              {choice.models.map((m) => <option key={m.id} value={m.id} title={m.id}>{label(m)}</option>)}
            </Select>
          ) : (
            <span id={id} className="min-w-0 font-semibold [overflow-wrap:anywhere]">{choice.models[0] !== undefined && label(choice.models[0])}</span>
          )}
        </div>
      </Card>
      {preferences?.modelGone && <p className="text-sm text-muted">{t("ai.saved_model_gone")}</p>}
    </section>
  );
}

/** Settings › AI services in the v6 layout. Honest: a row says how a service is set up, never that it works. */
export function AiServices() {
  const { t } = useTranslation();
  const { info, failure } = useVisibleTask();
  const choice = useModelChoice();
  const live = useAiLive();
  const signIn = useSignIn();
  // A sign-in just finished: the status is read again, so the row says Signed in (#434).
  const signedInCount = signIn.signedIn?.count ?? 0;
  const refreshStatus = live?.refresh;
  useEffect(() => { if (signedInCount > 0) void refreshStatus?.(); }, [signedInCount, refreshStatus]);
  const modelOf = (provider: Provider) => choice.models.find((m) => m.provider === provider)?.id ?? null;
  const row = (provider: Provider, children?: ReactNode) => {
    // OpenCode and Claude Code get their "Add a model" control (#486, #491); only where the live status exists.
    const more = live && isModelProvider(provider) ? <AddModels provider={provider} live={live} /> : undefined;
    return (
      <AccountRow key={provider} provider={provider} failed={failedProvider === provider} live={live} model={modelOf(provider)}>
        {more === undefined ? children : <>{children}{more}</>}
      </AccountRow>
    );
  };
  const failedProvider = failure !== null && STATUS[failure] !== undefined && info !== null ? info.provider : null;
  // Services the bridge offers (or the task runs) beyond the fixed rows get a row too, so none is hidden.
  // A service may bill per use or by subscription (OpenCode Zen vs Go, Z.ai): unless it is known to be pay-per-use it
  // goes in a neutral group that makes no billing claim.
  const offered = serviceProviders(choice.models, info).filter((p) => !ACCOUNTS.includes(p));
  const keyed = [...API_KEYS, ...offered.filter((p) => PAY_PER_USE.includes(p) && !API_KEYS.includes(p))];
  // OpenCode is listed whenever keys can be managed, so a key can be saved before its model is added (#482).
  const neutral = [...offered.filter((p) => !PAY_PER_USE.includes(p)), ...(live?.status.keys && !offered.includes("opencode") ? ["opencode" as const] : [])];
  // A key file problem: from this read, or from the last save or remove.
  const notice = live ? live.notice ?? live.status.problem : null;

  return (
    <div className="flex flex-col gap-[22px]">
      <p className="text-13 text-muted">{t(live ? "ai.intro_live" : "ai.intro")}</p>
      {live && !live.status.checkable && <p className="m-0 text-13 text-muted">{t("ai.status.update_chela")}</p>}

      <section className="flex flex-col gap-2">
        <h2 className="lbl">{t("ai.group.accounts")}</h2>
        <Card as="ul" variant="list">
          {row("claude_code", live?.state("claude_code") === "signed_in" ? undefined : <p>{t("ai.signin.claude_code")}</p>)}
          {row("chatgpt", <SubscriptionSignIn provider="chatgpt" signedIn={live?.state("chatgpt") === "signed_in"}><DeviceSteps command={LOGIN_COMMAND.chatgpt!} /><p className="text-muted">{t("ai.signin.chatgpt_alt")}</p></SubscriptionSignIn>)}
          {row("grok", <SubscriptionSignIn provider="grok" signedIn={live?.state("grok") === "signed_in"}><DeviceSteps command={LOGIN_COMMAND.grok!} /></SubscriptionSignIn>)}
        </Card>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="lbl">{t("ai.group.keys")}</h2>
        {live && live.status.notice !== null && <Notice tone="warn">{t(`ai.key.notice.${live.status.notice}`)}</Notice>}
        {live && (notice !== null) && <Notice tone="warn" role="alert">{t(`ai.key.problem.${notice}`)}</Notice>}
        <Card as="ul" variant="list">
          {keyed.map((provider) => row(provider))}
        </Card>
        <p className="text-13 text-muted">{t(live ? "ai.test.note" : "ai.keys.note")}</p>
      </section>

      {neutral.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="lbl">{t("ai.group.other")}</h2>
          <Card as="ul" variant="list">
            {neutral.map((provider) => row(provider))}
          </Card>
        </section>
      )}

      {choice.managed && choice.models.length > 0 && <ModelDefault />}
    </div>
  );
}
