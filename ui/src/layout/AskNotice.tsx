import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { useSection } from "./AppShell";
import { usePreferences } from "./preferences";
import { useAskAvailable, useSafetyChoice } from "./safety";

/** Why Send is held: chela cannot ask, or (it can again) this task started without asking. */
export function useAskHeldReason(): string {
  const { t } = useTranslation();
  return t(useAskAvailable() === true ? "safety.ask_started_without" : "safety.ask_unavailable");
}

/**
 * Asking is on but cannot be done here: says so before anything is sent, with the one way on. Nothing runs unasked by itself.
 * `id` names the sentence, so the held Send can point at it; `composer` is the message box this notice belongs to.
 */
export function AskNotice({ id, composer }: { id: string; composer: string }) {
  const { t } = useTranslation();
  const { setAsk } = useSafetyChoice();
  const preferences = usePreferences();
  const { newTask } = useSection();
  const canAsk = useAskAvailable() === true;
  const reason = useAskHeldReason();
  const turnOff = () => {
    // The button goes away with the notice: hand focus to the message box before it does.
    document.getElementById(composer)?.focus();
    setAsk(false);
    preferences?.change({ askCommands: false });
  };
  const action = canAsk
    ? newTask && <Button variant="secondary" size="sm" onClick={newTask.open}>{t("newtask.title")}</Button>
    : <Button variant="secondary" size="sm" onClick={turnOff}>{t("safety.ask_turn_off")}</Button>;
  return (
    <Notice role="alert" tone="warn" shape="card" action={action}>
      <span id={id}>{reason}</span>
    </Notice>
  );
}
