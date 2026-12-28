import { useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useHeadingFocus } from "../AppShell";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Notice } from "../../ui/Notice";
import { Page } from "../screen";
import { useJobLists } from "./provider";

/** One view of the screen: its page, its h1 (focused when the person moved here) and the way back to the overview. */
export function ViewPage({ title, intro, action, back = true, children }: {
  title: string; intro?: string; action?: ReactNode; back?: boolean; children: ReactNode;
}) {
  const { t } = useTranslation();
  const { moved, go } = useJobLists();
  const heading = useHeadingFocus();
  // Once, on arrival: a later read of the list must not pull focus back to the heading.
  useEffect(() => {
    if (moved) heading.current?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Page title={title} intro={intro} heading={heading} action={action}
      above={back ? <Button variant="ghost" size="sm" className="-ms-2 mb-1 self-start" onClick={() => go({ kind: "lists" })}>‹ {t("jobs.nav.all")}</Button> : undefined}>
      {children}
    </Page>
  );
}

/** A yes / no question before something that cannot be undone. Focus starts on the way out. */
export function Confirm({ title, keep, yes, tone = "danger", busy = false, onKeep, onYes, children }: {
  title: string; keep: string; yes: string; tone?: "danger" | "primary"; busy?: boolean;
  onKeep: () => void; onYes: () => void; children: ReactNode;
}) {
  const leave = () => { if (!busy) onKeep(); };
  return (
    <Dialog labelledBy="jobs-confirm-title" describedBy="jobs-confirm-body" onClose={leave}>
      <div className="flex flex-col gap-3 p-5">
        <h2 id="jobs-confirm-title" className="m-0 text-lg font-bold">{title}</h2>
        <div id="jobs-confirm-body" className="flex flex-col gap-2 text-14">{children}</div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" data-autofocus aria-disabled={busy || undefined} onClick={leave}>{keep}</Button>
          <Button variant={tone} aria-disabled={busy || undefined} onClick={() => { if (!busy) onYes(); }}>{yes}</Button>
        </div>
      </div>
    </Dialog>
  );
}

export function Problem({ children }: { children: ReactNode }) {
  return <Notice tone="bad" role="alert">{children}</Notice>;
}
