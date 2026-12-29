import { useTranslation } from "react-i18next";
import { useSafetyActions } from "../chat/SafetyChange";
import type { SafetyLevel } from "../protocol";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { useSection } from "./AppShell";
import { usePreferences } from "./preferences";
import { useAskAvailable, useSafetyChoice } from "./safety";

/** Why Send is held: chela cannot ask, or (it can again) this task started without asking. */
/** `changeable`: this chat's Safety button can turn asking on (#559). */
export function useAskHeldReason(changeable = false): string {
  const { t } = useTranslation();
  const available = useAskAvailable() === true;
  return t(!available ? "safety.ask_unavailable" : changeable ? "safety.ask_started_without_change" : "safety.ask_started_without");
}

/**
 * Asking is on but cannot be done here: says so before anything is sent, with the one way on. Nothing runs unasked by itself.
 * `id` names the sentence, so the held Send can point at it; `composer` is the message box this notice belongs to.
 */
export function AskNotice({ id, composer, changeable = false, level }: { id: string; composer: string; changeable?: boolean; level?: SafetyLevel }) {
  const { t } = useTranslation();
  const { setAsk } = useSafetyChoice();
  const preferences = usePreferences();
  const { newTask } = useSection();
  const canAsk = useAskAvailable() === true;
  const reason = useAskHeldReason(changeable);
  const actions = useSafetyActions();
  const turnOff = () => {
    // The button goes away with the notice: hand focus to the message box before it does.
    document.getElementById(composer)?.focus();
    setAsk(false);
    preferences?.change({ askCommands: false });
    // Said to the chat too, so that a later change of its level does not ask for what was turned off.
    if (level) actions?.send({ type: "without_asking", level: { sandbox: level.sandbox, ask: false } });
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
