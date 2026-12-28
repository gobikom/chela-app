import { useTranslation } from "react-i18next";
import { jobLists, type Summary } from "../../bridge/job-lists";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { Notice } from "../../ui/Notice";
import { RowButton } from "../../ui/RowButton";
import { Problem, ViewPage } from "./frame";
import { useJobLists } from "./provider";
import { folderLabel, listBadge, problemText } from "./text";
import { usePolled } from "./usePolled";
import { useReadOnly } from "./useReadOnly";

const running = (lists: Summary[]) => lists.some((list) => list.state === "running");

export function ListsView() {
  const { t } = useTranslation();
  const { go } = useJobLists();
  const readOnly = useReadOnly();
  const { value: lists, problem, reload } = usePolled(jobLists, running);
  const start = readOnly ? undefined : <Button variant="primary" onClick={() => go({ kind: "create" })}>{t("jobs.lists.new")}</Button>;
  return (
    <ViewPage title={t("jobs.nav.lists")} back={false} action={lists !== null && lists.length > 0 ? start : undefined}>
      {readOnly && <Notice tone="info">{t("jobs.unavailable.read_only")}</Notice>}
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
    </ViewPage>
  );
}
