import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { canManageConnectors, listConnectors, type ConnectorRow } from "../bridge/connectors";
import { useVisibleTask } from "../bridge/visible-task";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { CopyCommand } from "../ui/CopyCommand";
import { Notice } from "../ui/Notice";
import { ConnectorAdd } from "./ConnectorAdd";
import { ConnectorDetails } from "./ConnectorDetails";
import { NOTE, SECTION } from "./screen";

/**
 * Decision 2026-12-22 (owner): chela app may add and manage connectors by running `chela mcp ...` (the in-app form, layout L-A).
 * This reverses the old rule that `chela mcp add` is never offered because of secrets. What keeps it safe: a token or an
 * environment file is chosen with the native dialog and only its PATH goes to chela (`--auth-token-file`, `--env-file`); the app
 * never opens, reads, stores or logs the file or the token. The page never names a path (the desktop keeps it and hands back an
 * id). chela runs with an argument vector, no shell, and its own output is never shown: errors are fixed text chosen by exit code.
 * Connector names come from `chela mcp list --json`, are shown only inside `<bdi dir="ltr">` and are never logged (rule #21).
 * Plain web has no desktop to run chela, so it keeps the read-only page below.
 */
const LIST_COMMAND = "chela mcp list";

type View = { page: "list" } | { page: "add" } | { page: "details"; name: string };
type List = { kind: "loading" } | { kind: "ok"; rows: ConnectorRow[] } | { kind: "failed" };

/** How many connectors were connected for the visible task, and (in the desktop) the connectors set up in chela. */
export function Connectors() {
  return canManageConnectors() ? <ManagedConnectors /> : <ReadOnlyConnectors />;
}

function TaskCount() {
  const { t } = useTranslation();
  const { info } = useVisibleTask();
  const count = info?.connectors ?? null;
  return (
    <>
      <h2 className={SECTION}>{t("connectors.this_task")}</h2>
      <Card size="sm">
        <p className="font-semibold">
          {count === null ? t("connectors.unknown") : count === 0 ? t("connectors.count_zero") : t("connectors.count", { count })}
        </p>
      </Card>
    </>
  );
}

/** Plain web: no names, no toggles, and the command to run in Terminal. */
function ReadOnlyConnectors() {
  const { t } = useTranslation();
  return (
    <div>
      <p className="text-13 text-muted">{t("connectors.intro")}</p>
      <TaskCount />
      <h2 className={SECTION}>{t("connectors.setup_title")}</h2>
      <p className="mb-2 text-sm">{t("connectors.setup")}</p>
      <CopyCommand command={LIST_COMMAND} />
      <h2 className={SECTION}>{t("connectors.memory_title")}</h2>
      <p className="text-sm">{t("connectors.memory")}</p>
      <p className={NOTE}>{t("connectors.cant_manage")}</p>
    </div>
  );
}

function ManagedConnectors() {
  const { t } = useTranslation();
  const [view, setView] = useState<View>({ page: "list" });
  const [list, setList] = useState<List>({ kind: "loading" });
  const [notice, setNotice] = useState<"added" | "removed" | "gone" | null>(null);
  // What takes focus when the list comes back: the row that was opened, or the Add button.
  const [back, setBack] = useState<string | null>(null);
  const latest = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setList((now) => (now.kind === "ok" ? now : { kind: "loading" }));
    const result = await listConnectors();
    if (!alive.current || mine !== latest.current) return;
    setList(result.kind === "ok" ? { kind: "ok", rows: result.rows } : { kind: "failed" });
  }, []);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (view.page !== "list" || list.kind === "loading") return;
    const target = back === null ? null : document.querySelector<HTMLElement>(back === "add" ? "[data-connector-add-button]" : `[data-connector-row="${CSS.escape(back)}"]`);
    if (target) { target.focus(); setBack(null); }
  }, [view, list, back]);

  const open = (next: View, from: string) => { setBack(from); setNotice(null); setView(next); };
  const toList = () => { setView({ page: "list" }); void load(); };

  if (view.page === "add") {
    return <ConnectorAdd onBack={() => { setBack("add"); toList(); }} onAdded={() => { setNotice("added"); setBack("add"); toList(); }} />;
  }
  if (view.page === "details") {
    const found = list.kind === "ok" ? list.rows.find((row) => row.name === view.name) : undefined;
    if (found?.name) {
      return (
        <ConnectorDetails row={{ ...found, name: found.name }} onBack={() => { setBack(view.name); toList(); }}
          onToggled={(enabled) => setList((now) => now.kind === "ok" ? { kind: "ok", rows: now.rows.map((row) => row.name === view.name ? { ...row, enabled } : row) } : now)}
          onRemoved={(how) => { setNotice(how); setBack("add"); toList(); }} />
      );
    }
  }
  return (
    <div>
      <p className="text-13 text-muted">{t("connectors.intro")}</p>
      {notice === "added" && <Notice tone="info" role="status" className="mt-3" title={t("connectors.add.done")} data-connector-notice>{t("connectors.add.done_note")}</Notice>}
      {notice === "removed" && <Notice tone="info" role="status" className="mt-3" title={t("connectors.remove.done")} data-connector-notice>{t("connectors.remove.done_note")}</Notice>}
      {notice === "gone" && <Notice tone="info" role="status" className="mt-3" data-connector-notice>{t("connectors.details.gone")}</Notice>}
      <TaskCount />
      <h2 className={SECTION}>{t("connectors.list_title")}</h2>
      {list.kind === "loading" && <p role="status" className="text-sm text-muted">{t("connectors.list.loading")}</p>}
      {list.kind === "failed" && (
        <Notice tone="warn" role="alert" action={<Button variant="secondary" onClick={() => void load()}>{t("connectors.list.retry")}</Button>}>{t("connectors.list.failed")}</Notice>
      )}
      {list.kind === "ok" && list.rows.length === 0 && <p className="text-sm text-muted">{t("connectors.list.empty")}</p>}
      {list.kind === "ok" && list.rows.length > 0 && (
        <Card as="ul" variant="list" size="sm" data-connector-list>
          {list.rows.map((row, index) => (
            <li key={row.name ?? `unnamed-${index}`}>
              {row.name === null ? (
                <p className="m-0 px-4 py-2 text-sm text-muted">{t("connectors.list.unreadable")}</p>
              ) : (
                <button type="button" data-connector-row={row.name} onClick={() => open({ page: "details", name: row.name as string }, row.name as string)}
                  className="flex w-full min-w-0 items-center gap-3 px-4 py-2 text-start text-fg hover:bg-ctl focus-visible:outline-transparent focus-visible:shadow-focus-inset">
                  <bdi dir="ltr" className="min-w-0 flex-1 break-all font-mono text-xs">{row.name}</bdi>
                  {!row.enabled && <Badge>{t("connectors.list.off")}</Badge>}
                  <span className="shrink-0 text-xs text-muted">{t("connectors.list.view")}</span>
                  <span aria-hidden="true" className="shrink-0 text-muted">›</span>
                </button>
              )}
            </li>
          ))}
        </Card>
      )}
      <div className="mt-3"><Button variant="secondary" data-connector-add-button onClick={() => open({ page: "add" }, "add")}>{t("connectors.add.button")}</Button></div>
      <p className={NOTE}>{t("connectors.running_note")}</p>
      <h2 className={SECTION}>{t("connectors.memory_title")}</h2>
      <p className="text-sm">{t("connectors.memory")}</p>
      <p className={NOTE}>{t("connectors.manage_note")}</p>
    </div>
  );
}
