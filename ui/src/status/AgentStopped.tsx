import { useTranslation } from "react-i18next";

/** I-L: the bridge never restarts chela on its own, so say what happened and what to do. */
export function AgentStopped({ reason }: { reason: string }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="rounded-md border border-warn bg-panel p-4 text-sm">
      <p className="font-semibold text-warn">{t("stopped.title", { reason })}</p>
      <p className="mt-1 text-muted">{t("stopped.hint")}</p>
    </div>
  );
}
