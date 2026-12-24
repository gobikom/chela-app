import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Message, PromptNote } from "../bridge/store";

/** How many of the earlier messages show before the person asks for more. */
export const EARLIER_SHOWN = 3;

/**
 * The top of a task started with "Continue in chela" (#352, #509): the last few earlier messages that were really sent to chela as context,
 * dimmed by colour (never by opacity, so the text keeps its contrast), a button for the rest, and a divider before the new messages.
 * Reference only: it is drawn from what the deck kept in memory for this task, never saved and never logged.
 */
export function EarlierMessages({ earlier, source }: { earlier: NonNullable<Message["earlier"]>; source: PromptNote }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { messages, omitted } = earlier;
  if (messages.length === 0) return null;
  const hidden = Math.max(0, messages.length - EARLIER_SHOWN);
  const shown = open ? messages : messages.slice(hidden);
  const assistant = t(source === "codex" ? "chat.codex" : source === "closed" ? "chat.chela" : "chat.claude_code");
  return (
    <div className="mb-4 w-full self-stretch" data-earlier>
      <section aria-label={t("chat.earlier_label")} className="flex flex-col gap-1.5">
        <p className="m-0 text-13 font-semibold text-muted">{t("chat.earlier_label")}</p>
        <div id={listId} role="region" tabIndex={0} aria-label={t("chat.earlier_region")} className="max-h-[250px] overflow-y-auto rounded-sm">
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {shown.map((m, i) => (
              <li key={`${open ? 0 : hidden}-${i}`} data-earlier-message={m.role} className="flex flex-col gap-px border-0 border-s-2 border-solid border-line-subtle bg-ctl px-3 py-1.5 text-13 text-muted">
                <span className="text-xs font-semibold">{m.role === "user" ? t("chat.you") : assistant}</span>
                <span dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</span>
              </li>
            ))}
          </ul>
        </div>
        {hidden > 0 && (
          <div>
            <button type="button" className="rounded-sm px-1 text-13 text-text2 underline hover:text-fg" aria-expanded={open} aria-controls={listId} data-earlier-toggle onClick={() => setOpen((v) => !v)}>
              {open ? t("chat.earlier_less") : t("chat.earlier_more", { count: hidden })}
            </button>
          </div>
        )}
        {omitted && <p className="m-0 text-13 text-muted" data-earlier-omitted>{t("chat.earlier_omitted")}</p>}
        <p className="m-0 text-13 text-muted">{t("chat.earlier_hint")}</p>
      </section>
      <div role="separator" className="mt-3 flex items-center gap-2.5 text-xs text-muted before:h-px before:flex-1 before:bg-line-subtle after:h-px after:flex-1 after:bg-line-subtle">
        {t("chat.earlier_new")}
      </div>
    </div>
  );
}
