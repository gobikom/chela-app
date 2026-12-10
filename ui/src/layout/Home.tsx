import { useTranslation } from "react-i18next";
import { Icon, type IconName } from "../ui/icons";
import { HomeComposer } from "./Composer";
import { NotSentCard } from "./NotSent";

/** The four starting points chela really does (plan Q14). Each fills the draft; none sends anything. */
export const SUGGESTIONS = [
  { key: "sort", icon: "folder" },
  { key: "pdf", icon: "doc" },
  { key: "translate", icon: "translate" },
  { key: "rename", icon: "edit" },
] as const satisfies readonly { key: string; icon: IconName }[];

export type HomeProps = {
  draft: string;
  onDraft: (text: string) => void;
  folder: string | null;
  recent: string[];
  onFolder: (folder: string) => void;
  /** Two tasks are open: Send is refused and the page says so. */
  full: boolean;
  connected: boolean;
  /** Another command (a create, a close, a save) is waiting for the bridge. */
  busy: boolean;
  /** This Home's own create is waiting. */
  sending: boolean;
  /** The last message is still being handed to its new task: one at a time. */
  pending: boolean;
  /** Held first messages of tasks that are gone, never taken by the bridge: read-only cards, each owned by its task. */
  notSent: { task: string; text: string }[];
  onPutNotSent: (task: string) => void;
  /** The i18n key of why the last create was refused; the draft is still here. */
  error: string | null;
  onSend: () => void;
  /** Raised each time the person opens Home: the message box takes focus (0: it is only the empty state). */
  focusKey: number;
};

/**
 * Home (v6 `05-home`, D2): the title, the composer (message, folder + Safety chip, model picker, Send) and the four
 * suggestion cards. Send creates the task; the message is delivered as its first prompt by the deck. The open-tasks
 * list is a later batch (5d).
 */
export function Home({ draft, onDraft, folder, recent, onFolder, full, connected, busy, sending, pending, error, onSend, focusKey, notSent, onPutNotSent }: HomeProps) {
  const { t } = useTranslation();
  // Priority: what the person cannot fix here first, then what they can.
  const reason = !connected ? t("tabs.reason.offline")
    : full ? t("tabs.reason.limit")
      : busy ? t("tabs.reason.busy")
        : pending || sending ? t("home.reason.pending")
        : folder === null || folder === "" ? t("home.reason.no_folder")
          : draft.trim() === "" ? t("home.reason.empty")
            : null;
  // While a message is being created or handed to its task, the cards cannot replace what is held.
  const holding = pending || sending;
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto" data-home>
      <div className="mx-auto flex min-h-full w-full max-w-[780px] flex-col gap-5 px-8 pb-16 pt-10">
        <h1 className="text-center text-[28px] font-bold leading-tight tracking-[-0.02em]">{t("home.title")}</h1>
        {notSent.map(({ task, text }) => (
          <NotSentCard key={task} id={`home-notsent-${task}`} text={text} boxEmpty={draft === ""} onPut={() => onPutNotSent(task)} />
        ))}
        {full && <p role="status" className="rounded-xl bg-warn/[.12] px-3.5 py-2.5 text-[13px] text-warn" data-home-full>{t("home.full")}</p>}
        <HomeComposer value={draft} onChange={onDraft} onSend={onSend} reason={reason} folder={folder} recent={recent}
          onFolder={onFolder} busy={sending || busy} focusKey={focusKey}
          folderErrorId={error?.startsWith("folder.error.") ? "home-error" : undefined} />
        {/* Always mounted so a refusal or the wait is announced. */}
        <p id="home-error" role={error ? "alert" : "status"} className={error ? "text-sm text-warn" : holding ? "text-sm text-muted" : "sr-only"}>
          {error ? t(error) : sending ? t("home.sending") : pending ? t("home.reason.pending") : ""}
        </p>
        <section aria-label={t("home.suggestions")} className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5">
          {SUGGESTIONS.map(({ key, icon }) => (
            <button key={key} type="button" data-suggest={key} aria-disabled={holding || undefined} aria-describedby={holding ? "home-error" : undefined}
              onClick={() => { if (holding) return; onDraft(t(`home.suggest.${key}.prompt`)); document.getElementById("home-input")?.focus(); }}
              className="flex flex-col gap-1 rounded-2xl border border-line bg-card p-3.5 text-start text-fg motion-safe:transition-colors hover:border-accent/45 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
              <span className="text-accent"><Icon name={icon} size={18} /></span>
              <span className="text-[13.5px] font-semibold">{t(`home.suggest.${key}.title`)}</span>
              <span className="text-xs leading-[1.45] text-muted">{t(`home.suggest.${key}.desc`)}</span>
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}
