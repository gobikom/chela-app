import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { spoofable } from "../bridge/management";
import { useOwner, useOwnerStore } from "../bridge/owner";
import type { ApprovalAsk } from "../bridge/store";
import { Button } from "../ui/Button";

/**
 * Whether the card offers chela's masked `action` behind "Show details" (rule #21 reading: that text is the thing
 * being consented to, chela's own display copy, not diagnostics). `false` is fallback F1: no details block at all,
 * the card keeps its fixed title and the two buttons. `reason` is never shown either way.
 */
export const SHOW_APPROVAL_DETAILS = true;

/** Longest action text shown, in characters. */
export const ACTION_LIMIT = 2000;

/** Errors the bridge sends when it refuses an `approval_reply`: the answer did not land, so the buttons come back. */
const REFUSED = new Set(["unknown_approval", "bad_decision"]);

/**
 * One open ask. Never logs or renders `reason`, the tool string or any raw ack text. Native buttons, no autofocus and
 * no shortcut: the user may be typing in the composer, so the card announces itself (Chat) and never takes focus.
 */
export function ApprovalCard({ ask, client, showDetails = SHOW_APPROVAL_DETAILS }: {
  ask: ApprovalAsk;
  client: Pick<Client, "send">;
  showDetails?: boolean;
}) {
  const { t } = useTranslation();
  const owner = useOwnerStore();
  const error = useOwner((s) => s.error);
  const title = useId();
  const details = useId();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (sending && error !== null && REFUSED.has(error)) setSending(false);
  }, [sending, error]);

  const answer = (decision: "once" | "reject") => {
    setSending(true);
    // Clear a stale refusal so a repeat of the same code is seen as a new one.
    owner.setState({ error: null });
    if (!client.send({ type: "approval_reply", id: ask.id, decision })) {
      owner.getState().fail("approval_not_sent");
      setSending(false);
    }
  };

  const text = ask.action;
  const unsafe = spoofable(text);
  const chars = unsafe || text.length <= ACTION_LIMIT ? [] : Array.from(text);
  const cut = chars.length > ACTION_LIMIT;
  const shown = cut ? chars.slice(0, ACTION_LIMIT).join("") : text;
  const hasDetails = showDetails && text.trim() !== "";

  return (
    <section role="group" aria-labelledby={title}
      className="mb-4 flex flex-col gap-3 rounded-md border border-warn/35 bg-gradient-to-b from-warn/5 to-transparent p-4">
      <span className="self-start rounded-full border border-warn/40 bg-warn/10 px-1.5 text-xs text-warn">
        {t("attention.approval")}
      </span>
      <h3 id={title} className="text-sm font-semibold">{t(`approval.title.${ask.kind}`)}</h3>
      <p className="text-sm text-muted">{t("approval.body")}</p>
      {hasDetails && (
        <div className="flex flex-col gap-2">
          <Button variant="ghost" className="self-start px-3 py-1 text-xs" aria-expanded={open} aria-controls={details}
            onClick={() => setOpen((v) => !v)}>
            {t(open ? "approval.hide" : "approval.show")}
          </Button>
          {open && (
            <div id={details} className="flex flex-col gap-1">
              <p className="text-xs text-muted">{t("approval.details_label")}</p>
              {unsafe ? <p className="text-sm text-warn">{t("approval.unsafe_details")}</p> : (
                <>
                  <pre className="whitespace-pre-wrap break-all rounded-md border border-line bg-raised p-3 font-mono text-xs">
                    <bdi dir="ltr">{shown}</bdi>
                  </pre>
                  {cut && <p className="text-xs text-muted">{t("approval.shortened")}</p>}
                </>
              )}
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={sending} onClick={() => answer("once")}>{t("approval.allow")}</Button>
        <Button variant="ghost" disabled={sending} onClick={() => answer("reject")}>{t("approval.deny")}</Button>
        {sending && <span role="status" className="text-sm text-muted">{t("approval.sending")}</span>}
      </div>
    </section>
  );
}
