import { createContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { SetupCheck as SetupFacts } from "../bridge/management";
import type { ManagementState } from "../bridge/manager-client";
import { useVisibleTask } from "../bridge/visible-task";
import { Button } from "../ui/Button";
import { Icon, type IconName } from "../ui/icons";
import { CARD, NOTE } from "./screen";

type LinkStatus = ManagementState["status"];
type CheckState = SetupFacts["chela"]["state"];
export const SetupCheckContext = createContext<Pick<ManagementState, "setupCheck" | "status" | "firstSnapshotPending"> | null>(null);

const ICON: Record<CheckState, { name: IconName; tint: string }> = {
  ok: { name: "check", tint: "text-ok" },
  warn: { name: "alert", tint: "text-warn" },
  fail: { name: "x", tint: "text-bad" },
};
const CONNECTION = {
  ready: { state: "ok", code: "ready" },
  connecting: { state: "warn", code: "connecting" },
  closed: { state: "fail", code: "lost" },
  failed: { state: "fail", code: "lost" },
} as const;

function CheckRow({ state, title, label, hint, children }: {
  state: CheckState; title: string; label: string; hint?: string; children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <li data-row>
      <div className="flex min-h-[58px] items-start gap-3 px-4 py-3 text-sm">
        <span aria-hidden="true" className={`flex w-6 shrink-0 justify-center pt-0.5 ${ICON[state].tint}`}>
          <Icon name={ICON[state].name} size={18} />
        </span>
        <span className="sr-only">{t(`setup_check.state.${state}`)}: </span>
        <div className="grid min-w-0 flex-1 gap-x-3 gap-y-0.5 [overflow-wrap:anywhere] sm:grid-cols-[9rem_minmax(0,1fr)] [&:lang(th)]:leading-relaxed">
          <span className="font-semibold">{title}</span>
          <div>
            <p>{label}</p>
            {hint && <p className="text-13 text-muted">{hint}</p>}
            {children}
          </div>
        </div>
      </div>
    </li>
  );
}

export function SetupCheck({ check, status, pending, onOpenAi }: {
  check: SetupFacts | null; status: LinkStatus; pending: boolean; onOpenAi: () => void;
}) {
  const { t } = useTranslation();
  const { failure } = useVisibleTask();
  const connection = CONNECTION[status];
  return (
    <>
      <p className={NOTE}>{t(check ? "setup_check.intro" : pending ? "setup_check.checking" : "setup_check.unavailable")}</p>
      {/* Explicit role keeps list semantics in Safari when Tailwind removes the bullets. */}
      <ul role="list" className={CARD}>
        {check && (() => {
          const { chela, config, signIn, folder } = check;
          const { major, minor, patch } = chela.version;
          const needsSignIn = failure === "sign_in_required";
          return (
            <>
              <CheckRow title={t("setup_check.chela.title")} state={chela.state}
                label={t(`setup_check.chela.${chela.code}`, { version: `${major}.${minor}.${patch}` })}
                hint={chela.state === "ok" ? undefined : t(`setup_check.chela.${chela.code}_fix`)} />
              <CheckRow title={t("setup_check.config.title")} state={config.state}
                label={t(`setup_check.config.${config.code}`)}
                hint={config.state === "ok" ? undefined : t(`setup_check.config.${config.code}_fix`)} />
              <CheckRow title={t("setup_check.sign_in.title")} state={needsSignIn ? "warn" : signIn.state}
                label={t(`setup_check.sign_in.${needsSignIn ? "last_task_needs_sign_in" : signIn.code}`)}
                hint={needsSignIn ? t("setup_check.sign_in.last_task_needs_sign_in_fix") : undefined}>
                {needsSignIn && <Button variant="ghost" className="mt-2" onClick={onOpenAi}>{t("setup_check.sign_in.open_ai")}</Button>}
              </CheckRow>
              <CheckRow title={t("setup_check.folder.title")} state={folder.state}
                label={t(`setup_check.folder.${folder.code}`)}
                hint={folder.state === "ok" ? undefined : t(`setup_check.folder.${folder.code}_fix`)} />
            </>
          );
        })()}
        {/* ManagedApp's notice is the live announcer for connection changes. */}
        <CheckRow title={t("setup_check.bridge.title")} state={connection.state}
          label={t(`setup_check.bridge.${connection.code}`)}
          hint={connection.state === "ok" ? undefined : t(`setup_check.bridge.${connection.code}_fix`)} />
      </ul>
    </>
  );
}
