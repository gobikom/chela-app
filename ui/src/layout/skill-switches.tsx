import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listSkills, setSkill, canSwitchSkills, type SkillCode, type SkillListing } from "../bridge/skills-switch";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { Notice } from "../ui/Notice";
import { RowButton } from "../ui/RowButton";
import { Switch } from "../ui/Switch";

/**
 * The Skills on/off switches (#225, design option A). The setting is global (chela's `disabled_skills`): it applies to tasks that
 * start after the change, and a running task keeps its skills. The switch is optimistic: it moves at once, shows "Saving..." while the
 * desktop runs chela, and goes back with a plain message if chela did not save it. Rule #21: a skill name is only ever drawn inside
 * `<bdi dir="ltr">` and passed to the desktop; it is never put in a sentence, a log or an error text.
 */

/** What an error was about: the change asked for (`wanted`), or `remove` for a not-installed name. */
export type RowError = { code: SkillCode | "failed"; wanted: boolean; remove: boolean };
/** The confirmation line after a change. `undo`: the change can be taken back. */
export type Message = { kind: "on" | "off" | "already_on" | "already_off" | "removed"; name: string; undo: boolean };

const RETRY: readonly (SkillCode | "failed")[] = ["config_locked", "config_changed", "io_error", "failed"];
const DONE: Record<Message["kind"], [string, string]> = {
  on: ["done_on", "done_on_note"], off: ["done_off", "done_off_note"], already_on: ["already_on", "already_note"],
  already_off: ["already_off", "already_note"], removed: ["removed", "removed_note"],
};
const BODY: Record<SkillCode | "failed", string> = {
  config_locked: "e_locked", config_changed: "e_changed", io_error: "e_io", invalid_config: "e_invalid_config", home_unresolved: "e_home",
  cwd_unresolved: "e_cwd", not_found: "e_not_found", too_many: "e_too_many", usage: "e_generic", invalid_name: "e_generic",
  not_toggleable: "e_generic", failed: "e_failed",
};

export type Switches = {
  listing: SkillListing;
  /** The name being saved right now (one change at a time), or null. */
  saving: string | null;
  message: Message | null;
  errors: Readonly<Record<string, RowError>>;
  toggle: (name: string, enabled: boolean) => void;
  remove: (name: string) => void;
  retry: (name: string) => void;
  undo: () => void;
  dismissError: (name: string) => void;
  /** Open the "not installed" group and put focus on its first row (the too_many way out). */
  showUnknown: () => void;
  unknownOpen: boolean;
  setUnknownOpen: (open: boolean) => void;
};

/**
 * The switches of one work folder, or `null` where they must not be drawn: not the desktop, no folder, or chela cannot list
 * (an older chela, no JSON, a failure). Nothing is guessed: no list, no switch.
 */
export function useSkillSwitches(folder: string | null, active: boolean): { sw: Switches | null; listError: SkillCode | null; reload: () => void; clearMessage: () => void } {
  const [listing, setListing] = useState<SkillListing | null>(null);
  // chela answered the list with a reason (its settings file cannot be read, ...): the read-only screen says it.
  const [listError, setListError] = useState<SkillCode | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [errors, setErrors] = useState<Record<string, RowError>>({});
  const [unknownOpen, setUnknownOpen] = useState(true);
  const [focus, setFocus] = useState<{ target: string; n: number } | null>(null);
  const alive = useRef(true);
  const generation = useRef(0);
  const busy = useRef(false);
  const last = useRef<{ name: string; enabled: boolean } | null>(null);
  // A read asked for while a change is saving waits for it (the list would show the setting before it is written) and runs once it settles.
  const reload = useRef(false);
  const loadNow = useRef<() => void>(() => {});
  const clearMessage = useCallback(() => setMessage(null), []);
  // A read that got "busy" or failed is asked once more (not a loop); any answer about this chela, or a new folder, starts the count again.
  const retried = useRef(false);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => { alive.current = true; }, []);

  // Only the latest read may update the page (a request id): an earlier one that lands late, or a double mount's first, is dropped.
  // Only an answer ABOUT this chela changes what is shown: a busy or failed read keeps the switches the page already has.
  const load = useCallback(() => {
    if (!active || folder === null || !canSwitchSkills()) { generation.current += 1; setListing(null); setListError(null); return; }
    if (busy.current) { reload.current = true; return; }
    const mine = ++generation.current;
    void listSkills(folder).then((result) => {
      if (!alive.current || mine !== generation.current) return;
      if (result.kind === "busy" || result.kind === "failed") {
        if (!retried.current) { retried.current = true; loadNow.current(); }
        return;
      }
      retried.current = false;
      if (result.kind === "ok") { setListing(result.listing); setListError(null); }
      else if (result.kind === "unsupported") { setListing(null); setListError(null); }
      else { setListing(null); setListError(result.code); }
    });
  }, [active, folder]);
  loadNow.current = load;
  useEffect(() => { setMessage(null); setErrors({}); retried.current = false; load(); }, [load]);

  // Focus goes where it was or to the next sensible control after a row changes (the control that held it may be gone).
  useEffect(() => {
    if (focus === null) return;
    const root = document.querySelector("[data-skill-switches]");
    const el = root?.querySelector<HTMLElement>(focus.target) ?? root?.querySelector<HTMLElement>("[data-skill-switches-heading]");
    el?.focus();
  }, [focus]);
  const focusOn = (target: string) => setFocus((now) => ({ target, n: (now?.n ?? 0) + 1 }));

  const fail = (name: string, code: SkillCode | "failed", wanted: boolean, remove: boolean) => {
    setErrors((now) => ({ ...now, [name]: { code, wanted, remove } }));
    // The list was out of date or the settings changed elsewhere: read it again so the rows are true.
    if (code === "config_changed" || code === "not_found") load();
  };

  const change = useCallback((name: string, enabled: boolean, mode: "toggle" | "undo" | "remove") => {
    if (folder === null || busy.current) return;
    busy.current = true;
    setSaving(name);
    setMessage(null);
    setErrors((now) => { if (!(name in now)) return now; const next = { ...now }; delete next[name]; return next; });
    const remove = mode === "remove";
    // Optimistic: the switch moves now. A not-installed row stays until chela says it is gone.
    if (!remove) setListing((now) => now && { ...now, skills: now.skills.map((s) => (s.name === name ? { ...s, enabled } : s)) });
    void setSkill(folder, name, enabled).then((result) => {
      busy.current = false;
      if (!alive.current) return;
      if (reload.current) { reload.current = false; loadNow.current(); }
      setSaving(null);
      if (result.kind === "done") {
        if (remove) {
          setListing((now) => now && { ...now, unknown: now.unknown.filter((n) => n !== name) });
          setMessage({ kind: "removed", name, undo: false });
          last.current = null;
          focusOn("[data-unknown-remove]");
          return;
        }
        last.current = result.changed ? { name, enabled } : null;
        setMessage({ kind: result.changed ? (enabled ? "on" : "off") : enabled ? "already_on" : "already_off", name, undo: result.changed && mode !== "undo" });
        if (mode === "undo") focusOn(`[data-switch="${name}"]`);
        return;
      }
      if (!remove) setListing((now) => now && { ...now, skills: now.skills.map((s) => (s.name === name ? { ...s, enabled: !enabled } : s)) });
      fail(name, result.kind === "refused" ? result.code : "failed", enabled, remove);
    });
    // `fail` and `load` are stable enough for one change; the closure is rebuilt each render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder, load]);

  if (!active || listing === null) return { sw: null, listError, reload: load, clearMessage };
  const sw: Switches = {
    listing, saving, message, errors, unknownOpen, setUnknownOpen,
    toggle: (name, enabled) => change(name, enabled, "toggle"),
    remove: (name) => change(name, true, "remove"),
    retry: (name) => { const e = errors[name]; if (e) change(name, e.wanted, e.remove ? "remove" : "toggle"); },
    undo: () => { const l = last.current; if (l) change(l.name, !l.enabled, "undo"); },
    dismissError: (name) => setErrors((now) => { const next = { ...now }; delete next[name]; return next; }),
    showUnknown: () => { setUnknownOpen(true); window.setTimeout(() => focusOn("[data-unknown-remove]"), 0); },
  };
  return { sw, listError, reload: load, clearMessage };
}

/** The plain message for a list chela refused, above the read-only list. */
export function SkillListError({ code }: { code: SkillCode }) {
  const { t } = useTranslation();
  return (
    <Notice tone="warn" role="alert" data-skill-list-error title={t("skills.sw.list_error_title")} className="mb-3">
      <p className="m-0">{t(`skills.sw.${BODY[code]}`)}</p>
    </Notice>
  );
}

/** The "On" / "Off" words next to a switch, or "Saving..." with a spinner. Never colour alone. */
function StateWords({ id, enabled, saving }: { id: string; enabled: boolean; saving: boolean }) {
  const { t } = useTranslation();
  return saving
    ? <span id={id} className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-13 text-muted"><span aria-hidden="true" className="inline-block size-3 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />{t("skills.sw.saving")}</span>
    : <span id={id} className="shrink-0 whitespace-nowrap text-13 text-muted">{t(enabled ? "skills.sw.on" : "skills.sw.off")}</span>;
}

/** The error under a row or card: a plain message, and only where it can help, Try again (or the way to the not-installed names). */
export function SkillError({ name, error, sw }: { name: string; error: RowError; sw: Switches }) {
  const { t } = useTranslation();
  const tooMany = error.code === "too_many";
  return (
    <Notice tone="bad" role="alert" data-skill-error={name} className="mx-3 mb-2"
      title={tooMany ? t("skills.sw.e_too_many_t") : t(error.remove ? "skills.sw.err_remove" : error.wanted ? "skills.sw.err_turn_on" : "skills.sw.err_turn_off")}>
      <p className="m-0">{t(`skills.sw.${BODY[error.code]}`)}</p>
      <div className="mt-1 flex flex-wrap gap-2">
        {RETRY.includes(error.code) && <Button size="sm" variant="secondary" onClick={() => sw.retry(name)}>{t("skills.sw.retry")}</Button>}
        {tooMany && sw.listing.unknown.length > 0 && <Button size="sm" variant="secondary" onClick={sw.showUnknown}>{t("skills.sw.e_too_many_go")}</Button>}
        <Button size="sm" variant="ghost" onClick={() => sw.dismissError(name)}>{t("skills.sw.dismiss")}</Button>
      </div>
    </Notice>
  );
}

/** One skill: its name (opens the details), On/Off in words, and the switch. The switch is named by the skill's name. */
export function SwitchRow({ name, enabled, sw, onOpen, imported }: { name: string; enabled: boolean; sw: Switches; onOpen: () => void; imported?: { files: number } }) {
  const { t } = useTranslation();
  const saving = sw.saving === name;
  const nameId = `sw-name-${name}`;
  const stateId = `sw-state-${name}`;
  const error = sw.errors[name];
  return (
    <li data-imported={imported ? "" : undefined} className={imported ? "border-s-[3px] border-s-ring bg-ctl-h" : undefined}>
      <div className="flex min-w-0 items-center gap-1 pe-3">
        <RowButton data-row={name} onClick={onOpen} className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <bdi id={nameId} dir="ltr" className={`min-w-0 break-all font-mono text-xs ${enabled ? "text-fg" : "text-muted"}`}>{name}</bdi>
            {imported && <Badge tone="ok"><Icon name="check" size={12} />{t("skills.imp.new_badge")}</Badge>}
            {imported && <Badge>{t("skills.imp.files", { count: imported.files })}</Badge>}
          </span>
        </RowButton>
        <StateWords id={stateId} enabled={enabled} saving={saving} />
        <Switch size="sm" checked={enabled} data-switch={name} aria-labelledby={nameId} aria-describedby={stateId}
          aria-disabled={sw.saving !== null || undefined} aria-busy={saving || undefined}
          onChange={(next) => { if (sw.saving === null) sw.toggle(name, next); }} />
      </div>
      {error && <SkillError name={name} error={error} sw={sw} />}
    </li>
  );
}

/** A name that is off and no longer installed: "Remove from list" (chela's `enable`). */
export function UnknownRow({ name, sw }: { name: string; sw: Switches }) {
  const { t } = useTranslation();
  const nameId = `sw-unknown-${name}`;
  const saving = sw.saving === name;
  const error = sw.errors[name];
  return (
    <li>
      <div className="flex min-w-0 items-center justify-between gap-3 px-4 py-2">
        <bdi id={nameId} dir="ltr" className="min-w-0 break-all font-mono text-xs text-muted">{name}</bdi>
        <Button size="sm" variant="secondary" data-unknown-remove={name} aria-describedby={nameId} aria-busy={saving || undefined}
          aria-disabled={sw.saving !== null || undefined} onClick={() => { if (sw.saving === null) sw.remove(name); }}>
          {saving ? t("skills.sw.saving") : t("skills.sw.remove")}
        </Button>
      </div>
      {error && <SkillError name={name} error={error} sw={sw} />}
    </li>
  );
}

/** A built-in skill: no control, a lock and "Always on". */
export function BuiltinRow({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <li className="flex min-w-0 items-center justify-between gap-3 px-4 py-2">
      <bdi dir="ltr" className="min-w-0 break-all font-mono text-xs text-fg">{name}</bdi>
      <Badge tone="inert"><Icon name="lock" size={12} />{t("skills.sw.always_on")}</Badge>
    </li>
  );
}

/** The always-mounted confirmation line (so a screen reader announces it): "Turned off" · name, a name-free sentence, and Undo. */
export function SkillStatus({ sw }: { sw: Switches | null }) {
  const { t } = useTranslation();
  const m = sw?.message ?? null;
  return (
    <div role="status" data-skill-status>
      {m && sw && (
        <Notice tone="ok" icon="check" className="mb-2"
          action={m.undo ? <Button size="sm" variant="ghost" data-skill-undo onClick={sw.undo}>{t("skills.sw.undo")}</Button> : undefined}>
          <span>
            <span className="font-semibold">{t(`skills.sw.${DONE[m.kind][0]}`)}</span> · <bdi dir="ltr" className="font-mono">{m.name}</bdi>
          </span>
          <span>{t(`skills.sw.${DONE[m.kind][1]}`)}</span>
        </Notice>
      )}
    </div>
  );
}
