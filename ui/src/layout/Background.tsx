import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { newRequest } from "../bridge/manager-client";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { clock } from "../chat/helper-time";

/** The UI clock, ticking once per second only while `active`. Plain text, never a live region. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** The running mark of a background monitor; the state is always said in words beside it. */
function Spin() {
  return <span aria-hidden="true" className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />;
}

const FAILED_CODES = new Set(["unavailable", "unknown", "not_found"]);

/**
 * What chela keeps running in the background (the monitors only): each row with Stop, and one line
 * under the rows with the last stop the person asked for. Not drawn until this chat has had its
 * first monitor; after that it stays so the panel and the focus do not jump.
 */
export function Background({ client }: { client?: Pick<Client, "send"> | null }) {
  const { t } = useTranslation();
  const info = useOwner((s) => s.background);
  const seen = useOwner((s) => s.backgroundSeen);
  const stop = useOwner((s) => s.backgroundStop);
  const store = useOwnerStore();
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  // The target whose Stop button last took focus, to move focus to the heading if its row leaves.
  const focused = useRef<string | null>(null);
  const monitors = useMemo(() => (info?.state === "ok" ? info.items.filter((item) => item.kind === "monitor") : []), [info]);
  const now = useNow(monitors.length > 0);

  useLayoutEffect(() => {
    const was = focused.current;
    if (was === null || monitors.some((item) => item.target === was)) return;
    focused.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) heading.current?.focus();
  }, [monitors]);

  if (!seen) return null;
  // Unknown (no snapshot yet) reads as unavailable, not as a confirmed empty list.
  const unavailable = info === null || info.state !== "ok";
  const ok = info?.state === "ok";
  const unnamed = t("workspace.background.unnamed");
  const stopName = stop === null ? "" : stop.label || unnamed;
  const listed = stop !== null && monitors.some((item) => item.target === stop.target);
  const failure = stop !== null && ok && listed && stop.code !== null && FAILED_CODES.has(stop.code);
  // Only a stop chela took: a row can also leave because the program ended by itself.
  const gone = stop !== null && ok && !listed && stop.code === "stopping";

  const askStop = (target: string, label: string) => {
    const request = newRequest();
    store.getState().noteBackgroundStop(request, target, label);
    const sent = client?.send({ type: "stop_background", request, target });
    if (sent !== true) store.getState().apply({ type: "background_stop", request, target, code: "unknown" });
  };

  return (
    <Card as="section" data-background aria-labelledby={titleId}>
      <h2 id={titleId} ref={heading} tabIndex={-1} className="text-sm font-semibold">{t("workspace.background.title")}</h2>
      {unavailable ? (
        <p className="mt-2 text-sm text-muted">{t("workspace.background.unavailable")}</p>
      ) : (
        <>
          {monitors.length > 0 && (
            <>
              <p className="mt-2 text-sm text-muted">{t("workspace.background.note")}</p>
              <ul role="list" className="mt-2 space-y-2 text-sm text-muted">
                {monitors.map((item) => {
                  const name = item.label || unnamed;
                  const stopping = item.stopping === true;
                  const target = item.target;
                  // Waiting for the stop's answer also holds the button, like a taken stop.
                  const inert = stopping || (target !== undefined && stop !== null && stop.target === target && stop.code === null);
                  return (
                    <li key={`${item.kind}:${item.id}:${target ?? ""}`} className="flex items-start gap-2">
                      <Spin />
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-3 font-medium text-fg [overflow-wrap:anywhere]" title={name}>{name}</span>
                        <span className="block text-xs tabular-nums">
                          {stopping ? t("workspace.background.stopping") : clock((now - item.started_ms) / 1000)}
                        </span>
                      </span>
                      {target !== undefined && (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="shrink-0"
                          aria-label={t("workspace.background.stop_of", { name })}
                          aria-disabled={inert || undefined}
                          onFocus={() => { focused.current = target; }}
                          onBlur={() => { if (focused.current === target) focused.current = null; }}
                          onClick={() => {
                            if (inert) return;
                            const current = store.getState().backgroundStop;
                            if (current !== null && current.target === target && current.code === null) return;
                            askStop(target, item.label);
                          }}
                        >
                          {t("workspace.background.stop")}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {monitors.length === 0 && info !== null && info.omitted === 0 && (
            <p className="mt-2 text-sm text-muted">{t("workspace.background.none")}</p>
          )}
          {info !== null && info.omitted > 0 && (
            <p className="mt-2 text-sm text-muted">{t("workspace.background.more", { count: info.omitted })}</p>
          )}
          {gone && <p role="status" className="mt-2 text-sm text-muted">{t("workspace.background.stopped", { name: stopName })}</p>}
          {failure && <p role="alert" className="mt-2 text-sm text-warn">{t("workspace.background.failed")}</p>}
        </>
      )}
    </Card>
  );
}
