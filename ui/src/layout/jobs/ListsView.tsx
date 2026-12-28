import { useState } from "react";
import { useTranslation } from "react-i18next";
import { jobLists, removeJobList, type Problem as ProblemCode, type Summary } from "../../bridge/job-lists";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { Notice } from "../../ui/Notice";
import { RowButton } from "../../ui/RowButton";
import { Confirm, Problem, ViewPage } from "./frame";
import { useJobLists } from "./provider";
import { folderLabel, listBadge, problemText } from "./text";
import { usePolled } from "./usePolled";
import { useBlocked } from "./useBlocked";

const running = (lists: Summary[]) => lists.some((list) => list.state === "running");

export function ListsView() {
  const { t } = useTranslation();
  const { go } = useJobLists();
  const blocked = useBlocked();
  const { value: lists, problem, reload } = usePolled(jobLists, running);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ProblemCode | null>(null);
  const remove = async (id: string) => {
    setBusy(true);
    setRefused(null);
    const failure = await removeJobList(id);
    setBusy(false);
    setRemoving(null);
    if (failure) setRefused(failure.problem);
    reload();
  };
  const start = blocked ? undefined : <Button variant="primary" onClick={() => go({ kind: "create" })}>{t("jobs.lists.new")}</Button>;
  return (
    <ViewPage title={t("jobs.nav.lists")} back={false} action={lists !== null && lists.length > 0 ? start : undefined}>
      {blocked && <Notice tone="info">{t(blocked)}</Notice>}
      {refused && <Problem>{problemText(refused, t)}</Problem>}
      {problem && (
        <>
          <Problem>{problemText(problem, t)}</Problem>
          <Button variant="secondary" className="self-start" onClick={reload}>{t("status.retry")}</Button>
        </>
      )}
      {lists === null && !problem && <p role="status" className="m-0 text-13 text-muted">{t("jobs.loading")}</p>}
      {lists !== null && lists.length === 0 && (
        <Card variant="dashed" pad="lg" className="flex flex-col items-start gap-2">
          <h2 className="m-0 text-base font-bold text-fg">{t("jobs.empty.title")}</h2>
          <p className="m-0 text-14">{t("jobs.empty.body")}</p>
          <p className="m-0 text-13">{t("jobs.empty.example")}</p>
          {start}
        </Card>
      )}
      {lists !== null && lists.length > 0 && (
        <Card as="ul" variant="list" className="m-0 list-none">
          {lists.map((list) => {
            const badge = listBadge(list, t);
            // Nothing to open: the row says so and offers the one thing that can be done.
            if (list.state === "unreadable") {
              return (
                <li key={list.id} className="flex items-center gap-3 px-3.5 py-2.5">
                  <span className="flex min-w-0 flex-1 flex-col">
                    {list.name !== "" && <span className="text-14 [overflow-wrap:anywhere]"><bdi>{list.name}</bdi></span>}
                    <span id={`list-${list.id}`} className="text-13 text-muted">{t("jobs.lists.unreadable")}</span>
                  </span>
                  <Button variant="danger" size="sm" className="shrink-0" aria-describedby={`list-${list.id}`} onClick={() => setRemoving(list.id)}>
                    {t("jobs.remove.button")}
                  </Button>
                </li>
              );
            }
            return (
              <li key={list.id}>
                <RowButton onClick={() => go({ kind: "detail", id: list.id })}>
                  <span className="flex w-full items-start gap-3">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-14 [overflow-wrap:anywhere]"><bdi>{list.name}</bdi></span>
                      <span className="text-13 text-muted">
                        {t("jobs.lists.folder")}: <bdi dir="ltr">{folderLabel(list.folder, t)}</bdi> · {t("jobs.run.progress", { n: list.done, m: list.total })}
                      </span>
                    </span>
                    <Badge tone={badge.tone} className="shrink-0">{badge.label}</Badge>
                  </span>
                </RowButton>
              </li>
            );
          })}
        </Card>
      )}
      {removing !== null && (
        <Confirm title={t("jobs.remove.title")} keep={t("jobs.confirm.back")} yes={t("jobs.remove.button")} busy={busy}
          onKeep={() => setRemoving(null)} onYes={() => void remove(removing)}>
          <p className="m-0">{t("jobs.remove.body")}</p>
        </Confirm>
      )}
    </ViewPage>
  );
}
