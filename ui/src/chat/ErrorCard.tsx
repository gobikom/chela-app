import { useId } from "react";
import { useTranslation } from "react-i18next";
import { LOGIN_COMMAND } from "../layout/login-command";
import type { Provider, TurnFailureReason } from "../protocol";
import { Icon } from "../ui/icons";
import { CopyCommand } from "../ui/CopyCommand";

/**
 * A failed reply (v6 P0-10 error cards): What happened / Why / How to fix, then the actions that really exist today.
 * Built only from fixed keys and the closed `TurnFailureReason`, never from text chela sent (rule #21). It makes no
 * claim about the folder or about when a limit resets (the app cannot know), signs nobody in, and replays nothing:
 * "send your message again" means the person sends it.
 */
export function ErrorCard({ reason, provider, canSwitch, onNewTask, startingReason = null, managed = true }: {
  reason: TurnFailureReason;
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
}) {
  const { t } = useTranslation();
  const id = useId();
  const named = provider !== null && provider !== "other";
  const service = named ? t(`ai.provider.${provider}`) : t("err.service_generic");
  const command = provider === null ? undefined : LOGIN_COMMAND[provider];
  const signIn = reason === "sign_in_required";
  const switchable = reason === "sign_in_required" || reason === "usage_limit" || reason === "model_unavailable";
  const showAction = switchable && canSwitch && !!onNewTask;
  // Only a service that is known to use an API key gets the key wording; an unknown one gets neutral words.
  const KEY_PROVIDERS: Provider[] = ["anthropic", "openai", "zai", "deepseek", "opencode"];
  const fix = signIn
    ? t(command !== undefined ? "err.sign_in_required.fix_command"
      : provider === "claude_code" ? "err.sign_in_required.fix_app"
        : provider !== null && KEY_PROVIDERS.includes(provider) ? "err.sign_in_required.fix_key" : "err.sign_in_required.fix_unknown", { service })
    : reason === "usage_limit" ? t(canSwitch ? "err.usage_limit.fix" : "err.usage_limit.fix_wait")
      : reason === "model_unavailable" ? t(canSwitch ? "err.model_unavailable.fix" : "err.model_unavailable.fix_none")
        : reason === "unknown" ? t(managed ? "err.unknown.fix" : "err.unknown.fix_single")
          : t(`err.${reason}.fix`);
  return (
    <section data-error-card={reason} aria-labelledby={`${id}-t`}
      className="mt-2 flex flex-col gap-2.5 rounded-2xl border border-bad/45 bg-gradient-to-b from-bad/[.09] to-transparent p-4 text-start text-sm">
      <h3 id={`${id}-t`} className="flex items-start gap-2.5 text-[15.5px] font-semibold">
        <span className="mt-0.5 text-bad"><Icon name={signIn ? "lock" : "alert"} size={18} /></span>
        <span className="min-w-0">{t(`err.${reason}.title`)}</span>
      </h3>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        <dt className="whitespace-nowrap pt-px text-[12.5px] font-semibold text-muted">{t("err.what")}</dt>
        <dd className="m-0 text-text2 [overflow-wrap:anywhere]">{t(`err.${reason}.what`, { service })}</dd>
        <dt className="whitespace-nowrap pt-px text-[12.5px] font-semibold text-muted">{t("err.why")}</dt>
        <dd className="m-0 text-text2 [overflow-wrap:anywhere]">{t(`err.${reason}.why`)}</dd>
        <dt className="whitespace-nowrap pt-px text-[12.5px] font-semibold text-muted">{t("err.fix")}</dt>
        <dd className="m-0 text-text2 [overflow-wrap:anywhere]">
          <span>{fix}</span>
          {signIn && command !== undefined && (
            <span className="mt-2 flex flex-col gap-1.5">
              <span className="text-muted">{t("ai.signin.terminal")}</span>
              <CopyCommand command={command} />
              <span className="text-muted">{t("err.login_note")}</span>
            </span>
          )}
          {switchable && !showAction && <span className="mt-1.5 block text-muted">{t("err.more_services")}</span>}
        </dd>
      </dl>
      {showAction && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-error-action="new-task" aria-disabled={startingReason !== null || undefined}
            aria-describedby={startingReason !== null ? `${id}-starting` : undefined}
            onClick={() => { if (startingReason === null) onNewTask?.(); }}
            className="min-h-[32px] rounded-lg border border-control bg-ctl px-3 text-[13px] font-semibold text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-60">
            {t("err.new_task")}
          </button>
          {startingReason !== null && <span id={`${id}-starting`} className="text-xs text-muted">{startingReason}</span>}
        </div>
      )}
    </section>
  );
}
