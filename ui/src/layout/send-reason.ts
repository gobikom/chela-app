import { useTranslation } from "react-i18next";
import { useOnline } from "./online";

/**
 * Why Send cannot run now, in the person's language (null when it can). One list for both composers that start a task
 * (Home's, and Continue in chela on an imported chat), so they refuse for the same reasons in the same order: what the
 * person cannot fix here first, then what they can.
 */
export function useSendReason(input: { connected: boolean; full: boolean; busy: boolean; sending: boolean; folder: string | null; text: string; hasAttachments?: boolean }): string | null {
  const { t } = useTranslation();
  const online = useOnline();
  return !online ? t("offline.send_reason")
    : !input.connected ? t("tabs.reason.offline")
    : input.full ? t("tabs.reason.limit")
      : input.busy ? t("tabs.reason.busy")
        : input.sending ? t("home.reason.pending")
        : input.folder === null || input.folder === "" ? t("home.reason.no_folder")
          : input.text.trim() === "" && !input.hasAttachments ? t("home.reason.empty")
            : null;
}
