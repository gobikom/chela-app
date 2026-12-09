import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import type { Provider, TurnFailureReason } from "../protocol";
import { CopyCommand } from "../ui/CopyCommand";
import { useHeadingFocus } from "./AppShell";
import { modelLabel, useModelChoice } from "./model-choice";
import { usePreferences } from "./preferences";

const SECTION = "mb-2 mt-8 text-xs font-semibold uppercase tracking-wide text-muted";
const CARD = "divide-y divide-line rounded-md border border-line bg-panel";
const NOTE = "mt-2 text-sm text-muted";

/** Terminal commands that sign in. Constants, never translated and never text from chela. */
const LOGIN_COMMAND: Partial<Record<Provider, string>> = { chatgpt: "chela login codex", grok: "chela login grok" };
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

export function ServiceRow({ provider, status }: { provider: Provider; status: string | null }) {
  const { t } = useTranslation();
  const choice = useModelChoice();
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
          <p className="text-muted">
            {t(SIGNIN_NOTE[provider] ?? "ai.signin.api_key")}
            {SIGNIN_NOTE[provider] === undefined && !choice.managed && (
              <>
                {" "}
                <a href={API_KEY_DOC} target="_blank" rel="noopener noreferrer"
                  className="rounded-md text-accent underline underline-offset-2 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                  {t("ai.signin.api_key_link")}
                </a>
              </>
            )}
          </p>
          {/* The desktop chat window denies new windows, so a link would do nothing: show the address to copy instead. */}
          {SIGNIN_NOTE[provider] === undefined && choice.managed && (
            <>
              <p className="mb-1 mt-2 text-muted">{t("ai.signin.api_key_copy")}</p>
              <CopyCommand command={API_KEY_DOC} />
            </>
          )}
          </>
        ) : (
          <>
            <p className="mb-1 text-muted">{t("ai.signin.terminal")}</p>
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

/** AI services: which model this task runs, the model for new tasks, and how to sign in. Nothing here is live status. */
export function AiServices() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const { info, failure } = useVisibleTask();
  const choice = useModelChoice();
  const preferences = usePreferences();
  const modelValue = (id: string, provider: Provider) =>
    t("ai.model_value", { model: modelLabel(id), service: t(`ai.provider.${provider}`) });

  // The task's model may be unknown (null): then only its service is shown, or nothing at all.
  // A null model with no known service ("other": the bridge omitted or sent an unknown one) has nothing to show.
  const taskLine = info === null ? null
    : info.model !== null ? modelValue(info.model, info.provider)
      : info.provider === "other" ? null
        : t(`ai.provider.${info.provider}`);
  const providers = serviceProviders(choice.models, info);
  const status = failure !== null ? (STATUS[failure] ?? null) : null;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[780px] px-6 py-8">
        <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold outline-none">{t("ai.title")}</h1>
        <p className="mt-1 text-sm text-muted">{t("ai.intro")}</p>

        {taskLine !== null && (
          <>
            <h2 className={SECTION}>{t("ai.this_task")}</h2>
            <div className="rounded-md border border-line bg-panel px-4 py-3 text-sm">
              <p className="font-semibold" title={info?.model ?? undefined}>{taskLine}</p>
              <p className="text-muted">{t("ai.this_task_hint")}</p>
            </div>
          </>
        )}

        {choice.managed && choice.models.length > 0 && (
          <>
            <h2 className={SECTION}>{t("ai.new_tasks")}</h2>
            {choice.canChoose ? (
              <>
                <div role="radiogroup" aria-label={t("ai.new_tasks")} className="flex flex-col gap-2">
                  {choice.models.map((model) => {
                    const ids = { title: `model-${model.id}-title` };
                    return (
                      <label
                        key={model.id}
                        title={model.id}
                        className="flex cursor-pointer items-start gap-3 rounded-md border border-line bg-panel px-4 py-3 text-sm motion-safe:transition-colors hover:bg-raised has-[:checked]:border-accent has-[:checked]:bg-accent/5 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent"
                      >
                        <input
                          type="radio"
                          name="new-task-model"
                          value={model.id}
                          checked={choice.selected?.id === model.id}
                          onChange={() => {
                            choice.select(model.id);
                            preferences?.change({ model: model.id });
                          }}
                          aria-labelledby={ids.title}
                          className="peer sr-only"
                        />
                        <span aria-hidden="true" className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border border-control peer-checked:border-accent peer-checked:before:h-2 peer-checked:before:w-2 peer-checked:before:rounded-full peer-checked:before:bg-accent" />
                        <span id={ids.title} className="flex min-w-0 flex-wrap items-center gap-2 font-semibold">
                          {modelValue(model.id, model.provider)}
                          {model.id === choice.defaultModel && " "}
                          {model.id === choice.defaultModel && (
                            <span className="rounded-full bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent">{t("ai.default_badge")}</span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <p className={NOTE}>{t("ai.new_tasks_hint")}</p>
              </>
            ) : (
              <p className={NOTE}>{t("ai.model_single")}</p>
            )}
            {preferences?.modelGone && <p className={NOTE}>{t("ai.saved_model_gone")}</p>}
            {preferences?.available && (
              <p role="status" className="mt-2 text-sm text-warn">{preferences.notSavedModel ? t("settings.not_saved") : ""}</p>
            )}
          </>
        )}

        {providers.length > 0 && (
          <>
            <h2 className={SECTION}>{t("ai.services")}</h2>
            <ul className={CARD}>
              {providers.map((provider) => (
                <ServiceRow key={provider} provider={provider} status={info?.provider === provider ? status : null} />
              ))}
            </ul>
          </>
        )}
        <p className={NOTE}>{t("ai.cant_check")}</p>
      </div>
    </div>
  );
}
