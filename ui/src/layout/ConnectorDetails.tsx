import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { removeConnector, setConnectorEnabled, testConnector, type ConnectorRow, type TestResult } from "../bridge/connectors";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Notice } from "../ui/Notice";
import { Switch } from "../ui/Switch";
import { DangerConfirm } from "./ConnectorConfirm";
import { refusalKey } from "./connector-text";
import { SECTION } from "./screen";

/**
 * One connector's details, built only from what `chela mcp list --json` gives: the name, On or Off, how it connects, the address's
 * host or the program's file name, whether a token is stored, how many extra settings, and the time limit. Never the full
 * address or command line, an argument, a token or an environment key. A name, address or file name is shown only inside
 * `<bdi dir="ltr">` and never logged (rule #21).
 */
export function ConnectorDetails({ row, onBack, onToggled, onRemoved }: {
  row: ConnectorRow & { name: string };
  onBack: () => void;
  onToggled: (enabled: boolean) => void;
  /** The connector is gone: removed here, or chela no longer has it. */
  onRemoved: (how: "removed" | "gone") => void;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  const working = useRef(false);
  const [enabled, setEnabled] = useState(row.enabled);
  const [problem, setProblem] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const [confirm, setConfirm] = useState<HTMLElement | null>(null);
  useEffect(() => {
    heading.current?.focus();
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const toggle = async (next: boolean) => {
    if (working.current) return;
    working.current = true;
    setProblem(null);
    const outcome = await setConnectorEnabled(row.name, next);
    working.current = false;
    if (!alive.current) return;
    if (outcome === "done") { setEnabled(next); onToggled(next); }
    else if (outcome === "not_found") onRemoved("gone");
    else setProblem(outcome === "failed" ? "connectors.details.toggle_failed" : refusalKey(outcome));
  };

  const check = async () => {
    if (working.current) return;
    working.current = true;
    setChecking(true);
    setResult(null);
    const outcome = await testConnector(row.name);
    working.current = false;
    if (!alive.current) return;
    setChecking(false);
    setResult(outcome);
  };

  const remove = async () => {
    if (working.current) return;
    working.current = true;
    setProblem(null);
    const outcome = await removeConnector(row.name);
    working.current = false;
    if (!alive.current) return;
    if (outcome === "done") onRemoved("removed");
    else if (outcome === "not_found") onRemoved("gone");
    else setProblem(outcome === "failed" ? "connectors.remove.failed" : refusalKey(outcome));
  };

  const lines: { key: string; label: string; value: ReactNode }[] = [
    { key: "by", label: t("connectors.details.connects_by"), value: t(row.transport === "web" ? "connectors.add.type_web" : "connectors.add.type_local") },
    ...(row.target ? [{ key: "target", label: t(row.transport === "web" ? "connectors.details.address" : "connectors.details.program"), value: <bdi dir="ltr" className="font-mono">{row.target}</bdi> }] : []),
    ...(row.transport === "web" ? [{ key: "token", label: t("connectors.details.token"), value: t(row.token ? "connectors.details.token_added" : "connectors.details.token_none") }] : []),
    ...(row.transport === "program" ? [{ key: "env", label: t("connectors.details.env"), value: row.envCount > 0 ? t("connectors.details.env_values", { count: row.envCount }) : t("connectors.details.env_none") }] : []),
    { key: "timeout", label: t("connectors.details.timeout"), value: row.timeoutSecs === null ? t("connectors.details.timeout_default") : t("connectors.details.seconds", { count: row.timeoutSecs }) },
  ];

  const tested = result?.kind === "tested" ? result : null;
  return (
    <div className="flex flex-col gap-4" data-connector-details>
      <div><Button variant="ghost" aria-label={t("connectors.back_label")} onClick={onBack}><span aria-hidden="true">‹</span> {t("connectors.back")}</Button></div>
      <div className="flex min-w-0 items-center gap-3">
        <h2 ref={heading} tabIndex={-1} className="min-w-0 break-all text-lg font-semibold text-fg outline-none"><bdi dir="ltr" className="font-mono">{row.name}</bdi></h2>
        <Badge tone={enabled ? "ok" : "neutral"} data-connector-state>{t(enabled ? "connectors.details.on" : "connectors.details.off")}</Badge>
      </div>
      <Card as="dl" size="sm" className="m-0 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2">
        {lines.map((line) => (
          <div key={line.key} className="contents">
            <dt className="text-13 text-muted">{line.label}</dt>
            <dd className="m-0 min-w-0 break-all text-13 text-fg">{line.value}</dd>
          </div>
        ))}
      </Card>

      <div className="flex flex-col gap-1">
        <Switch checked={enabled} onChange={(next) => void toggle(next)} label={t("connectors.use_new_tasks")} description={t("connectors.details.use_note")} />
      </div>
      {problem !== null && <Notice tone="bad" role="alert" data-connector-problem>{t(problem)}</Notice>}

      <h3 className={SECTION}>{t("connectors.details.check_title")}</h3>
      <div className="flex flex-col items-start gap-2">
        <Button variant="secondary" aria-disabled={checking || undefined} aria-busy={checking || undefined} onClick={() => void check()} data-connector-check>
          {checking ? t("connectors.details.checking") : t("connectors.details.check")}
        </Button>
        <div role="status" data-connector-test>
          {tested?.status === "ok" && <p className="m-0 text-13 text-fg"><Badge tone="ok">{t("connectors.test.ok", { count: tested.toolCount ?? 0 })}</Badge></p>}
          {tested && tested.status !== "ok" && (
            <Notice tone="warn" title={t(`connectors.test.${tested.status}`)}>{tested.status === "timeout" ? t("connectors.test.timeout_fix") : null}</Notice>
          )}
          {result && result.kind !== "tested" && <Notice tone="warn">{t(result.kind === "failed" ? "connectors.test.failed" : refusalKey(result.kind))}</Notice>}
        </div>
      </div>

      <h3 className={SECTION}>{t("connectors.remove.title_section")}</h3>
      <div><Button variant="danger" onClick={(event) => setConfirm(event.currentTarget)}>{t("connectors.remove.button")}</Button></div>
      {confirm !== null && (
        <DangerConfirm anchor={confirm} name={row.name} title="connectors.remove.title" body="connectors.remove.body" yes="connectors.remove.yes"
          onClose={() => setConfirm(null)} onYes={() => { setConfirm(null); void remove(); }} />
      )}
    </div>
  );
}
