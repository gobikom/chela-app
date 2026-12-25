import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Message, PromptNote } from "../bridge/store";
import { ScrollFade } from "../ui/ScrollFade";

/** How many of the earlier messages show before the person asks for more. */
export const EARLIER_SHOWN = 3;

/**
 * The top of a task started with "Continue in chela" (#352, #509): the last few earlier messages that were really sent to chela as context,
 * dimmed by colour (never by opacity, so the text keeps its contrast), a button for the rest, and a divider before the new messages.
 * Reference only: it is drawn from what the deck kept in memory for this task, never saved and never logged.
 */
export function EarlierMessages({ earlier, source, status }: { earlier: NonNullable<Message["earlier"]>; source: PromptNote; status?: Message["promptStatus"] }) {
  const { t } = useTranslation();
  const { messages, omitted } = earlier;
  const [open, setOpen] = useState(false);
  const listId = useId();
  const box = useRef<HTMLDivElement>(null);
  // The list takes a tab stop only while it really scrolls (so a keyboard can scroll it); measured on layout changes, never on a timer.
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    // A group that has focus keeps its tab stop even if it stops overflowing, so focus is never dropped from under the person.
    const measure = () => setScrolls((was) => el.scrollHeight > el.clientHeight + 1 || (was && document.activeElement === el));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [open, messages.length]);
  if (messages.length === 0) return null;
  const hidden = Math.max(0, messages.length - EARLIER_SHOWN);
  const shown = open ? messages : messages.slice(hidden);
  const assistant = t(source === "codex" ? "chat.codex" : source === "closed" ? "chat.chela" : "chat.claude_code");
  return (
    <div className="mb-4 w-full self-stretch" data-earlier>
      <section aria-label={t("chat.earlier_label")} className="flex flex-col gap-1.5">
        <p className="m-0 text-13 font-semibold text-muted">{t("chat.earlier_label")}</p>
        <ScrollFade to="bg" scrollRef={box} id={listId} role="group" tabIndex={scrolls ? 0 : undefined} aria-label={t("chat.earlier_region")} className="max-h-[250px] rounded-sm">
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {shown.map((m, i) => (
              <li key={`${open ? 0 : hidden}-${i}`} data-earlier-message={m.role} className="flex flex-col gap-px border-0 border-s-2 border-solid border-line-subtle bg-ctl px-3 py-1.5 text-13 text-muted">
                <span className="text-xs font-semibold">{m.role === "user" ? t("chat.you") : assistant}</span>
                <span dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</span>
              </li>
            ))}
          </ul>
        </ScrollFade>
        {hidden > 0 && (
          <div>
            <button type="button" className="rounded-sm px-1 text-13 text-text2 underline hover:text-fg" aria-expanded={open} aria-controls={listId} data-earlier-toggle onClick={() => setOpen((v) => !v)}>
              {open ? t("chat.earlier_less") : t("chat.earlier_more", { count: hidden })}
            </button>
          </div>
        )}
        {omitted && <p className="m-0 text-13 text-muted" data-earlier-omitted>{t("chat.earlier_omitted")}</p>}
        {/* One accurate line once the prompt went out; while the send is pending or unconfirmed the line makes no claim about delivery. */}
        <p className="m-0 text-13 text-muted" data-earlier-hint>{t(status === "pending" || status === "unknown" ? "chat.earlier_hint_unsure" : "chat.earlier_hint")}</p>
      </section>
      <p className="m-0 mt-3 flex items-center gap-2.5 text-xs text-muted" data-earlier-divider>
        <span aria-hidden="true" className="h-px flex-1 bg-line-subtle" />
        {t("chat.earlier_new")}
        <span aria-hidden="true" className="h-px flex-1 bg-line-subtle" />
      </p>
    </div>
  );
}
