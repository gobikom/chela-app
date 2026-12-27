import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { usePreferences } from "./preferences";
import { useSafetyChoice } from "./safety";

/** Asking is on but cannot be done: says so before anything is sent, with the one way on. Nothing runs unasked by itself. */
export function AskNotice() {
  const { t } = useTranslation();
  const { setAsk } = useSafetyChoice();
  const preferences = usePreferences();
  return (
    <Notice role="alert" tone="warn" shape="card" action={
      <Button variant="secondary" size="sm" onClick={() => { setAsk(false); preferences?.change({ askCommands: false }); }}>{t("safety.ask_turn_off")}</Button>
    }>
      {t("safety.ask_unavailable")}
    </Notice>
  );
}
