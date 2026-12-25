import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { createContext, Fragment, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { GROUPS } from "../layout/Skills";
import { skillsOffered } from "../layout/screen";
import type { SkillSource } from "../protocol";
import { Field } from "../ui/Field";
import { Popover } from "../ui/Popover";
import { findMarkClass, findMatches } from "./find-text";

type Entry = { name: string; source: SkillSource };

type Picker = {
  /** Open (or close) the picker from the Skills chip; the chip is its anchor. */
  toggleFromChip: (chip: HTMLElement) => void;
  /** Open (from the chip or by typing `/`). */
  open: boolean;
  /** Open from typing `/`: the message box is then the list's combobox. */
  slashOpen: boolean;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  listId: string;
  activeId: string | undefined;
  /** The list has options on screen: only then may the message box point at it (aria-controls). */
  hasList: boolean;
};

const PickerContext = createContext<Picker | null>(null);

/** The picker of the surrounding task chat, or null (Home: the Skills chip then opens the Skills page). */
export const useSkillsPicker = () => useContext(PickerContext);

/** The text to put in the message box for skill `name`: `/name ` at the start, replacing a half-typed `/word` there. */
export function insertSkill(text: string, name: string): string {
  return `/${name} ${text.replace(/^\/\S*\s*/, "")}`;
}

/** The skills whose name holds `query` (case-insensitive), grouped in the order of the Skills page. A bare `/` lists them all. */
export function filterSkills(items: readonly Entry[], query: string): { source: SkillSource; names: string[] }[] {
  const wanted = query.trim().toLowerCase();
  return GROUPS.map((source) => ({
    source,
    names: items.filter((i) => i.source === source && i.name.toLowerCase().includes(wanted)).map((i) => i.name),
  })).filter((g) => g.names.length > 0);
}

/**
 * The searchable skill list of a task chat (#467), opened by the "/ Skills" chip or by typing `/` at the start of an empty message.
 * One list for both: arrows move, Enter puts `/name ` in the message box, Escape closes. It never navigates. Choosing only fills the box:
 * on Send, a message that starts with `/name` of a listed skill goes to chela as a skill prompt (chat/skill-prompt.ts), whether the
 * name came from here or was typed by hand. Skill names are third-party text (rule #21): text nodes only, never logged.
 * Zero matches: no listbox is drawn, a polite status line says so (the region stays mounted while the picker is open, so a screen reader
 * hears the text when it appears), the arrow/insert hints go and Enter is a normal send, so a typed `/command` chela knows still goes out.
 */
export function SkillsPickerProvider({ composerId, visible = true, children }: { composerId: string; /** This task's chat is the one on screen: a hidden task's picker is closed and cannot open. */ visible?: boolean; children: ReactNode }) {
  const { t } = useTranslation();
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const list = useOwner((s) => s.taskInfo?.skillList ?? null);
  // On a Claude Code model an older chela ignores a per-turn skill (chela#536, fixed in 1.64.0), so the picker is not offered: no list on "/",
  // and the Skills chip goes to the Skills page as on Home. It follows the task's current model.
  const offered = useOwner((s) => skillsOffered(s.taskInfo));
  const listId = useId();
  const [chip, setChip] = useState<HTMLElement | null>(null);
  const [typed, setTyped] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);
  const slashQuery = /^\/[^\s]*$/.test(text) ? text.slice(1) : null;
  useEffect(() => { if (slashQuery === null) setDismissed(false); }, [slashQuery]);
  // The draft that was in the box when the chat hid: a `/` draft does not reopen the list on return, only typing again does.
  const [hiddenDraft, setHiddenDraft] = useState<string | null>(null);
  useEffect(() => { if (hiddenDraft !== null && text !== hiddenDraft) setHiddenDraft(null); }, [text, hiddenDraft]);
  const slash = offered && visible && chip === null && slashQuery !== null && !dismissed && hiddenDraft !== text && list !== null && list.items.length > 0;
  const open = offered && visible && (chip !== null || slash);
  // Task panels stay mounted when hidden: the picker closes with the chat, so it never sits over another task or edits a hidden draft.
  useEffect(() => {
    if (!visible) { setChip(null); setTyped(""); setHiddenDraft(aui.composer().getState().text); }
  }, [visible, aui]);
  // The model changed to a Claude Code one while the list was open from the chip: it closes and does not come back by itself.
  // When it is offered again (the model changed back), a "/" already in the box does not open the list by itself.
  const wasOffered = useRef(offered);
  useEffect(() => {
    if (!offered) { setChip(null); setTyped(""); }
    else if (!wasOffered.current && slashQuery !== null) setDismissed(true);
    wasOffered.current = offered;
  }, [offered, slashQuery]);
  const query = chip !== null ? typed : slashQuery ?? "";
  const groups = useMemo(() => filterSkills(list?.items ?? [], query), [list, query]);
  const flat = useMemo(() => groups.flatMap((g) => g.names), [groups]);
  useEffect(() => setActive(0), [query, open]);
  const at = Math.min(active, Math.max(0, flat.length - 1));
  const optionId = (name: string) => `${listId}-${name}`;
  const activeId = open && flat.length > 0 ? optionId(flat[at]!) : undefined;

  // Arrow keys move the selection inside an overflowing list: keep the chosen option on screen (nearest edge, so nothing jumps).
  useEffect(() => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  const close = (refocus: boolean) => {
    setChip(null);
    setTyped("");
    setDismissed(true);
    if (refocus) document.getElementById(composerId)?.focus();
  };
  const pick = (name: string) => {
    aui.composer().setText(insertSkill(aui.composer().getState().text, name));
    close(true);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Enter that confirms an input-method choice (Thai, Japanese…) belongs to the input method, not to this list.
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") { close(false); return; }
    if (event.key === "Escape") { event.preventDefault(); close(true); return; }
    if (flat.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((at + (event.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length);
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      pick(flat[at]!);
    }
  };
  const value: Picker = {
    toggleFromChip: (el) => { setTyped(""); setDismissed(false); setChip((now) => (now === el ? null : el)); },
    open, slashOpen: slash, onKeyDown, listId, activeId, hasList: flat.length > 0,
  };
  const anchor = chip ?? (slash ? document.getElementById(composerId) : null);

  return (
    <PickerContext.Provider value={offered ? value : null}>
      {children}
      {open && (
        // Popover puts focus back on its anchor when it closes itself (Escape), which is the chip or the message box.
        <Popover anchor={anchor} label={t("chat.skills.title")} width={340} escapeScope="popover" onClose={() => close(false)}>
          {chip !== null && (
            <Field size="sm" type="text" autoFocus value={typed} onChange={(event) => setTyped(event.target.value)} onKeyDown={onKeyDown}
              role="combobox" aria-expanded={flat.length > 0} aria-controls={flat.length > 0 ? listId : undefined} aria-activedescendant={activeId} aria-autocomplete="list"
              aria-label={t("chat.skills.search")} placeholder={t("chat.skills.search")} className="mb-1 w-full" />
          )}
          {flat.length > 0 && (
            <div id={listId} role="listbox" aria-label={t("chat.skills.title")} className="flex max-h-72 flex-col gap-px overflow-y-auto">
              {groups.map((group) => (
                <div key={group.source} role="group" aria-labelledby={`${listId}-g-${group.source}`}>
                  <div id={`${listId}-g-${group.source}`} className="px-2.5 pb-0.5 pt-1.5 text-11.5 font-bold uppercase tracking-[.04em] text-muted">{t(`skills.group_${group.source}`)}</div>
                  {group.names.map((name) => (
                    <div key={name} id={optionId(name)} role="option" aria-selected={name === flat[at]}
                      onMouseDown={(event) => event.preventDefault()} onClick={() => pick(name)}
                      className="flex cursor-pointer items-baseline rounded-md px-2.5 py-1.5 text-13 text-fg hover:bg-ctl-h aria-selected:bg-ctl-h">
                      <bdi dir="ltr" className="min-w-0 break-all font-mono text-12.5"><Highlighted name={name} query={query} /></bdi>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {/* Always mounted while the picker is open: a live region that appears together with its text is often not announced. */}
          <div role="status" aria-live="polite">
            {flat.length === 0 && <p className="px-2.5 py-2 text-13 text-muted">{t(list === null ? "skills.names_unavailable" : "chat.skills.no_match")}</p>}
          </div>
          <p aria-hidden="true" className="flex gap-3 px-2.5 pb-0.5 pt-1.5 text-11.5 text-muted">
            {flat.length > 0 && <><span>{t("chat.skills.hint_choose")}</span><span>{t("chat.skills.hint_insert")}</span></>}
            <span>{t("chat.skills.hint_close")}</span>
          </p>
        </Popover>
      )}
    </PickerContext.Provider>
  );
}

/** `/name` with the typed letters marked (the same mark as the find bar). */
function Highlighted({ name, query }: { name: string; query: string }) {
  const matches = findMatches(name, query.trim());
  let from = 0;
  return (
    <>
      {"/"}
      {matches.map(({ start, end }) => {
        const before = name.slice(from, start);
        from = end;
        return <Fragment key={start}>{before}<mark className={findMarkClass(false)}>{name.slice(start, end)}</mark></Fragment>;
      })}
      {name.slice(from)}
    </>
  );
}

/** The task chat's message box: the same input, plus the list's keys and its listbox wiring (a textarea may not take role=combobox) while the list is open from typing `/`. */
export function ComposerInput(props: ComponentProps<typeof ComposerPrimitive.Input>) {
  const picker = useSkillsPicker();
  const wired = picker !== null && picker.slashOpen;
  return (
    <ComposerPrimitive.Input {...props} onKeyDown={picker?.onKeyDown}
      {...(wired && { ...(picker.hasList && { "aria-controls": picker.listId }), "aria-activedescendant": picker.activeId, "aria-autocomplete": "list" as const })} />
  );
}
