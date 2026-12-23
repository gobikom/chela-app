import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import type { Provider, TurnFailureReason } from "../protocol";
import { CopyCommand } from "../ui/CopyCommand";
import { LOGIN_COMMAND } from "./login-command";
import { modelLabel, useModelChoice } from "./model-choice";
import { usePreferences } from "./preferences";
import { Select } from "../ui/Select";
import { Badge } from "../ui/Badge";
import { Card } from "../ui/Card";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { PROVIDER_LETTER } from "../ui/ProviderTile";
import { Notice } from "../ui/Notice";
import { KEY_PROVIDERS, type KeyProvider } from "../bridge/ai-services";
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
  const hasKey = !isKeyProvider(provider) || state === "key_saved" || state === "set_outside";
  const testable = live != null && live.status.checkable && provider !== "claude_code";
  const keyed = live != null && isKeyProvider(provider);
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
        {failed ? (
          <Badge tone="warn"><span aria-hidden="true" className="text-11">✕</span>{t("ai.chip.failed")}</Badge>
        ) : state !== undefined ? (
          <StatusPill state={state} />
        ) : (
          <Badge><span aria-hidden="true" className="text-11">–</span>{t(setup)}</Badge>
        )}
        {testable && <TestButton provider={provider} name={t(`ai.provider.${provider}`)} live={live} model={model ?? null} hasKey={hasKey} describedBy={resultId} />}
      </div>
      {(children !== undefined || keyed || testable) && (
        <div className="mt-2.5 flex min-w-0 flex-col gap-2 pl-[46px] text-13 text-text2">
          {children}
          {keyed && <KeyField provider={provider} name={t(`ai.provider.${provider}`)} saved={state === "key_saved"} last4={live.status.saved[provider] ?? null} live={live} />}
          {testable && <TestResultLine id={resultId} provider={provider} live={live} model={model ?? null} hasKey={hasKey} />}
        </div>
      )}
    </li>
  );
}

/**
 * "Add a model" on a key card (#486): switches for the models the host lists for the service. Each applies at once
 * (a Switch, not a checkbox beside a Save). Without a key there are no switches, so none can add a model that then
 * could not run. Only where the live status exists; a service with no list shows nothing.
 */
function AddModels({ provider, live }: { provider: KeyProvider; live: Live }) {
  const { t } = useTranslation();
  const choice = useModelChoice();
  const [open, setOpen] = useState(false);
  const body = useId();
  const hint = useId();
  const row = live.status.models[provider];
  if (row === undefined || row.addable.length === 0) return null;
  const service = t(`ai.provider.${provider}`);
  // The host's own key check (saved or in its environment): not chela's status, which can be busy or fail.
  if (!row.keyPresent) return <p className="m-0 text-muted">{t("ai.models.need_key", { service })}</p>;
  const full = choice.models.length >= MODEL_LIMIT;
  const problem = live.modelNotice;
  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button variant="secondary" size="sm" aria-expanded={open} aria-controls={body} onClick={() => setOpen(!open)}>
          {t("ai.models.add")}<span className="sr-only"> {service}</span>
          <span aria-hidden="true" className={`inline-flex ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={14} /></span>
        </Button>
      </div>
      <div id={body} hidden={!open} className="flex flex-col gap-2">
        {open && (
          <>
            <p id={hint} className="m-0 text-13 text-muted">{t("ai.models.hint", { service })}</p>
            <div role="group" aria-label={t("ai.models.add")} aria-describedby={hint} className="flex flex-col gap-1">
              {row.addable.map((id) => {
                const on = row.added.includes(id);
                // A pending switch is aria-disabled, not disabled, so focus stays where it is; the guard stops a second activation.
                const saving = live.savingModels.has(id);
                return (
                  <Switch key={id} size="sm" label={modelLabel(id)} description={<span className="[overflow-wrap:anywhere]">{id}</span>} checked={on}
                    className={saving ? "opacity-60" : ""} aria-disabled={saving || undefined} disabled={!on && full}
                    onChange={(next) => { if (!saving) void live.setModel(provider, id, next); }} />
                );
              })}
            </div>
            {full && <p className="m-0 text-13 text-muted">{t("ai.models.full", { max: MODEL_LIMIT })}</p>}
          </>
        )}
      </div>
      {problem !== null && <Notice tone="warn" role="alert">{t(`ai.models.problem.${problem}`, { max: MODEL_LIMIT })}</Notice>}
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
  const modelOf = (provider: Provider) => choice.models.find((m) => m.provider === provider)?.id ?? null;
  const row = (provider: Provider, children?: ReactNode) => {
    // A key card with a closed model list gets its "Add a model" control (#486); only where the live status exists.
    const more = live && isKeyProvider(provider) ? <AddModels provider={provider} live={live} /> : undefined;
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
          {row("claude_code", <p>{t("ai.signin.claude_code")}</p>)}
          {row("chatgpt", <SignInSteps signedIn={live?.state("chatgpt") === "signed_in"}><DeviceSteps command={LOGIN_COMMAND.chatgpt!} /><p className="text-muted">{t("ai.signin.chatgpt_alt")}</p></SignInSteps>)}
          {row("grok", <SignInSteps signedIn={live?.state("grok") === "signed_in"}><DeviceSteps command={LOGIN_COMMAND.grok!} /></SignInSteps>)}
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
