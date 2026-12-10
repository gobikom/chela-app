import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import type { Provider, TurnFailureReason } from "../protocol";
import { CopyCommand } from "../ui/CopyCommand";
import { modelLabel, useModelChoice } from "./model-choice";
import { usePreferences } from "./preferences";
import { CARD } from "./screen";


/** Terminal commands that sign in. Constants, never translated and never text from chela. */
const LOGIN_COMMAND: Partial<Record<Provider, string>> = { chatgpt: "chela login codex", grok: "chela login grok" };
/** The steps line above the command. `chela login codex` and `chela login grok` both print a link and a code (device-code flow); they open no browser. */
const STEPS: Partial<Record<Provider, string>> = { chatgpt: "ai.signin.device_steps", grok: "ai.signin.device_steps" };
const SIGNIN_NOTE: Partial<Record<Provider, string>> = { claude_code: "ai.signin.claude_code" };
const STATUS: Partial<Record<TurnFailureReason, string>> = {
  sign_in_required: "ai.status.sign_in_required",
  usage_limit: "ai.status.usage_limit",
  model_unavailable: "ai.status.model_unavailable",
};
/** Short, distinct avatar text per service (decorative; the name is always next to it). */
const INITIAL: Record<Provider, string> = {
  claude_code: "Cl", anthropic: "An", chatgpt: "G", openai: "O", grok: "X", zai: "Z", deepseek: "D", opencode: "Oc", other: "?",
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
        className="rounded-md text-accent underline underline-offset-2 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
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
        {INITIAL[provider]}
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
  claude_code: { text: "C", cls: "bg-[#d97757] text-[#1a0d06]" },
  chatgpt: { text: "G", cls: "bg-[#f0f0f0] text-[#141414]" },
  grok: { text: "X", cls: "bg-[#e8e8e3] text-[#0c0c0c]" },
  anthropic: { text: "A", cls: "border-[1.5px] border-[#d97757] text-[#d97757]" },
  openai: { text: "O", cls: "border-[1.5px] border-text2 text-text2" },
  zai: { text: "Z", cls: "border-[1.5px] border-dashed border-muted text-muted" },
  deepseek: { text: "D", cls: "border-[1.5px] border-dashed border-muted text-muted" },
  opencode: { text: "Oc", cls: "border-[1.5px] border-dashed border-muted text-muted" },
  other: { text: "+", cls: "border-[1.5px] border-dashed border-muted text-muted" },
};
const ACCOUNTS: readonly Provider[] = ["claude_code", "chatgpt", "grok"];
/** Billed per token or request, so "pay-per-use" is true. Only providers known to bill this way are listed. */
const PAY_PER_USE: readonly Provider[] = ["anthropic", "openai", "deepseek"];
/** Always shown in the pay-per-use group (the README's two API-key services). */
const API_KEYS: readonly Provider[] = ["anthropic", "openai"];
const CHIP = "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-[9px] py-0.5 text-xs font-semibold leading-normal";

/**
 * One v6 row: mark, name and subtitle, and exactly one status chip. The chip states only what the app can know: how the
 * service is set up (a fixed label) or that the visible task's last turn failed for this service. Never "Verified".
 */
function AccountRow({ provider, failed, children }: { provider: Provider; failed: boolean; children?: ReactNode }) {
  const { t } = useTranslation();
  const mark = MARK[provider] ?? MARK.other;
  const setup = ACCOUNTS.includes(provider)
    ? provider === "claude_code" ? "ai.chip.claude_code" : "ai.chip.terminal"
    : "ai.chip.outside";
  return (
    <li className="px-4 py-3 text-sm">
      <div className="flex min-h-[34px] flex-wrap items-center gap-x-3 gap-y-1">
        <span aria-hidden="true" className={`grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] text-sm font-extrabold ${mark.cls}`}>
          {mark.text}
        </span>
        <div className="flex min-w-[150px] flex-1 flex-col leading-[1.4] [overflow-wrap:anywhere]">
          <span className="font-semibold">{t(`ai.provider.${provider}`)}</span>
          <span className="text-[13px] text-muted">{t(`ai.sub.${provider}`)}</span>
        </div>
        {failed ? (
          <span className={`${CHIP} bg-warn/[.12] text-warn`}><span aria-hidden="true" className="text-[11px]">✕</span>{t("ai.chip.failed")}</span>
        ) : (
          <span className={`${CHIP} bg-ctl-h text-text2`}><span aria-hidden="true" className="text-[11px]">–</span>{t(setup)}</span>
        )}
      </div>
      {children !== undefined && <div className="mt-2.5 flex min-w-0 flex-col gap-2 pl-[46px] text-[13px] text-text2">{children}</div>}
    </li>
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
      <div className={CARD}>
        <div className="flex min-h-[58px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
          <div className="flex min-w-[150px] flex-1 flex-col">
            <label htmlFor={id}>{t("ai.new_tasks")}</label>
            <span id={hint} className="text-[13px] text-muted">{t(choice.canChoose ? "ai.new_tasks_hint" : "ai.model_single")}</span>
          </div>
          {choice.canChoose ? (
            <select
              id={id}
              aria-describedby={hint}
              value={choice.selected?.id ?? ""}
              onChange={(event) => {
                choice.select(event.target.value);
                preferences?.change({ model: event.target.value });
              }}
              className="min-h-[36px] w-[300px] max-w-full appearance-none rounded-[10px] border border-control bg-ctl bg-[linear-gradient(45deg,transparent_50%,hsl(var(--muted))_50%),linear-gradient(135deg,hsl(var(--muted))_50%,transparent_50%)] bg-[length:5px_5px] bg-[position:calc(100%-16px)_50%,calc(100%-11px)_50%] bg-no-repeat py-2 pl-3 pr-[30px] text-sm text-fg hover:bg-ctl-h"
            >
              {choice.models.map((m) => <option key={m.id} value={m.id} title={m.id}>{label(m)}</option>)}
            </select>
          ) : (
            <span id={id} className="min-w-0 font-semibold [overflow-wrap:anywhere]">{choice.models[0] !== undefined && label(choice.models[0])}</span>
          )}
        </div>
      </div>
      {preferences?.modelGone && <p className="text-sm text-muted">{t("ai.saved_model_gone")}</p>}
      {preferences?.available && (
        <p role="status" className="text-sm text-warn">{preferences.notSavedModel ? t("settings.not_saved") : ""}</p>
      )}
    </section>
  );
}

/** Settings › AI services in the v6 layout. Honest: a row says how a service is set up, never that it works. */
export function AiServices() {
  const { t } = useTranslation();
  const { info, failure } = useVisibleTask();
  const choice = useModelChoice();
  const failedProvider = failure !== null && STATUS[failure] !== undefined && info !== null ? info.provider : null;
  // Services the bridge offers (or the task runs) beyond the fixed rows get a row too, so none is hidden.
  // A service may bill per use or by subscription (OpenCode Zen vs Go, Z.ai): unless it is known to be pay-per-use it
  // goes in a neutral group that makes no billing claim.
  const offered = serviceProviders(choice.models, info).filter((p) => !ACCOUNTS.includes(p));
  const keyed = [...API_KEYS, ...offered.filter((p) => PAY_PER_USE.includes(p) && !API_KEYS.includes(p))];
  const neutral = offered.filter((p) => !PAY_PER_USE.includes(p));

  return (
    <div className="flex flex-col gap-[22px]">
      <p className="text-[13px] text-muted">{t("ai.intro")}</p>

      <section className="flex flex-col gap-2">
        <h2 className="lbl">{t("ai.group.accounts")}</h2>
        <ul className={CARD}>
          <AccountRow provider="claude_code" failed={failedProvider === "claude_code"}>
            <p>{t("ai.signin.claude_code")}</p>
          </AccountRow>
          <AccountRow provider="chatgpt" failed={failedProvider === "chatgpt"}>
            <DeviceSteps command={LOGIN_COMMAND.chatgpt!} />
            <p className="text-muted">{t("ai.signin.chatgpt_alt")}</p>
          </AccountRow>
          <AccountRow provider="grok" failed={failedProvider === "grok"}>
            <DeviceSteps command={LOGIN_COMMAND.grok!} />
          </AccountRow>
        </ul>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="lbl">{t("ai.group.keys")}</h2>
        <ul className={CARD}>
          {keyed.map((provider) => <AccountRow key={provider} provider={provider} failed={failedProvider === provider} />)}
        </ul>
        <p className="text-[13px] text-muted">{t("ai.keys.note")}</p>
      </section>

      {neutral.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="lbl">{t("ai.group.other")}</h2>
          <ul className={CARD}>
            {neutral.map((provider) => <AccountRow key={provider} provider={provider} failed={failedProvider === provider} />)}
          </ul>
        </section>
      )}

      {choice.managed && choice.models.length > 0 && <ModelDefault />}
    </div>
  );
}
