import { useId } from "react";
import { useTranslation } from "react-i18next";
import { KEY_PROVIDERS as APP_KEY_PROVIDERS } from "../bridge/ai-services";
import { useHostKeys } from "./host-keys";
import { LOGIN_COMMAND } from "../layout/login-command";
import type { FailureClass, Provider, TurnFailureReason } from "../protocol";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { CopyCommand } from "../ui/CopyCommand";

/**
 * A failed reply (v6 P0-10 error cards): What happened / Why / How to fix, then the actions that really exist today.
 * Built only from fixed keys and the closed `TurnFailureReason`, never from text chela sent (rule #21). It makes no
 * claim about the folder or about when a limit resets (the app cannot know), signs nobody in, and replays nothing:
 * "send your message again" means the person sends it.
 */
export function ErrorCard({ reason, detail = null, provider, canSwitch, onNewTask, startingReason = null, managed = true, replyNumber = null }: {
  reason: TurnFailureReason;
  /** The fixed class the bridge gave a generic failure (`unknown`, `claude_code_failed`): shown as "Details: <class>" so it can be reported. Never text from chela. */
  detail?: FailureClass | null;
  /** The task's AI service, when known. */
  provider: Provider | null;
  /** The catalog has a model from a service other than this task's, so a new task can really use another service. */
  canSwitch: boolean;
  /** Home with the model picker open; absent when there is no Home (a single-task page). */
  onNewTask?: (() => void) | null;
  /** A create is in flight: the action waits (aria-disabled, with this reason) so it cannot race the picker request. */
  startingReason?: string | null;
  /** A managed task (it can be closed and a new one started); false on the single-task page. */
  managed?: boolean;
  /** Set when the chat holds several cards of this reason (#518): the card's landmark name then carries the number of the reply it belongs to, so no two are named alike. */
  replyNumber?: number | null;
}) {
  const { t } = useTranslation();
  const id = useId();
  // The one per-window capability answer (never a status probe): where the host keeps the key itself, the key wording is the app's own.
  const hostKeys = useHostKeys();
  const named = provider !== null && provider !== "other";
  const service = named ? t(`ai.provider.${provider}`) : t("err.service_generic");
  const command = provider === null ? undefined : LOGIN_COMMAND[provider];
  const signIn = reason === "sign_in_required";
  const switchable = reason === "sign_in_required" || reason === "usage_limit" || reason === "model_unavailable";
  const showAction = switchable && canSwitch && !!onNewTask;
  // Only a service that is known to use an API key gets the key wording; an unknown one gets neutral words. Where the app
  // itself keeps the key (desktop, a service it stores a key for) the step is the app's own field; elsewhere it is chela's setup.
  const KEY_PROVIDERS: Provider[] = ["anthropic", "openai", "zai", "deepseek", "opencode"];
  const appKey = signIn && command === undefined && provider !== null && (APP_KEY_PROVIDERS as readonly string[]).includes(provider);
  // #518: for a service whose key this app keeps, the cause is about the key, not about signing in. It does not say a key is saved: the card never asks.
  const keyed = appKey && hostKeys;
  // The setup-only key line (fix_key) is used for a key service without a sign-in command and without the app's own key field.
  const keyFix = signIn && !keyed && command === undefined && provider !== "claude_code" && provider !== null && KEY_PROVIDERS.includes(provider);
  // M3 (QA7): when the cause or the fix is about the key, the title says so too: "sign in" is the wrong word for an API key.
  const title = t(signIn && (keyed || keyFix) ? "err.sign_in_required.title_key" : `err.${reason}.title`);
  const fix = signIn
    ? keyed ? t("err.sign_in_required.fix_app_key", { settings: t("settings.title"), ai: t("settings.tab.ai") })
    : t(command !== undefined ? "err.sign_in_required.fix_command"
      : provider === "claude_code" ? "err.sign_in_required.fix_app"
        : provider !== null && KEY_PROVIDERS.includes(provider) ? "err.sign_in_required.fix_key" : "err.sign_in_required.fix_unknown", { service })
    : reason === "usage_limit" ? t(canSwitch ? "err.usage_limit.fix" : "err.usage_limit.fix_wait")
      : reason === "model_unavailable" ? t(canSwitch ? "err.model_unavailable.fix" : "err.model_unavailable.fix_none")
        : reason === "unknown" ? t(managed ? "err.unknown.fix" : "err.unknown.fix_single")
          : reason === "context_too_long" || reason === "claude_code_failed" ? t(managed ? `err.${reason}.fix` : `err.${reason}.fix_single`)
          : t(`err.${reason}.fix`);
  return (
    <Notice as="section" tone="bad" data-error-card={reason} className="mt-2" icon={signIn ? "lock" : "alert"}
      {...(replyNumber !== null ? { "aria-label": t("err.card_named", { title, number: replyNumber }) } : { "aria-labelledby": `${id}-t` })}
      title={<h3 id={`${id}-t`} className="m-0 text-15.5 font-semibold">{title}</h3>}>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        <dt className="whitespace-nowrap pt-px text-12.5 font-semibold text-muted">{t("err.what")}</dt>
        <dd className="m-0 text-text2 [overflow-wrap:anywhere]">{t(`err.${reason}.what`, { service })}</dd>
        <dt className="whitespace-nowrap pt-px text-12.5 font-semibold text-muted">{t("err.why")}</dt>
        <dd className="m-0 text-text2 [overflow-wrap:anywhere]">{t(keyed ? "err.sign_in_required.why_key" : `err.${reason}.why`)}</dd>
        <dt className="whitespace-nowrap pt-px text-12.5 font-semibold text-muted">{t("err.fix")}</dt>
        <dd className="m-0 text-text2 [overflow-wrap:anywhere]">
          <span>{fix}</span>
          {signIn && command !== undefined && (
            <span className="mt-2 flex flex-col gap-1.5">
              <span className="text-muted">{t("ai.signin.terminal")}</span>
              <CopyCommand command={command} />
              <span className="text-muted">{t("err.login_note")}</span>
            </span>
          )}
          {switchable && !showAction && <MoreServices />}
        </dd>
      </dl>
      {detail !== null && (
        <p className="m-0 text-xs text-muted [overflow-wrap:anywhere]" data-error-detail={detail}>{t("err.detail", { code: detail })}</p>
      )}
      {showAction && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" data-error-action="new-task" aria-disabled={startingReason !== null || undefined}
            aria-describedby={startingReason !== null ? `${id}-starting` : undefined}
            onClick={() => { if (startingReason === null) onNewTask?.(); }}>
            {t("err.new_task")}
          </Button>
          {startingReason !== null && <span id={`${id}-starting`} className="text-xs text-muted">{startingReason}</span>}
        </div>
      )}
    </Notice>
  );
}

/** Where another service is set up: the app's own Settings › AI services when the host manages keys, chela's setup otherwise. */
function MoreServices() {
  const { t } = useTranslation();
  const keys = useHostKeys();
  return <span className="mt-1.5 block text-muted">{keys ? t("err.more_services_app", { settings: t("settings.title"), ai: t("settings.tab.ai") }) : t("err.more_services")}</span>;
}
