import { Fragment, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { spoofable } from "../bridge/management";
import { Icon } from "../ui/icons";
import { CopyButton, type CopyResult } from "./CopyButton";
import type { Match } from "./find-text";
import type { Reply, RenderNode } from "./markdown-reply";

export function Markdown({ tree, matches, activeIndex, activeRef, beginCopy }: {
  tree: Reply;
  matches: Match[];
  activeIndex: number | undefined;
  activeRef: RefObject<HTMLElement>;
  beginCopy: () => (result: CopyResult) => void;
}) {
  const { t } = useTranslation();
  const { projection, nodes } = tree;
  const children = (nodes: RenderNode[]) => nodes.map((node, i) => <Fragment key={i}>{draw(node)}</Fragment>);

  function highlight(start: number, end: number) {
    // Find's nonoverlapping matches are sorted. Skip those wholly before this leaf.
    let lo = 0;
    let hi = matches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (matches[mid]!.end <= start) lo = mid + 1;
      else hi = mid;
    }
    if (start === end || lo === matches.length || matches[lo]!.start >= end) return projection.slice(start, end);
    let cursor = start;
    const pieces = [];
    for (let i = lo; i < matches.length && matches[i]!.start < end; i++) {
      const match = matches[i]!;
      const from = Math.max(start, match.start);
      const to = Math.min(end, match.end);
      const active = i === activeIndex;
      pieces.push(<Fragment key={i}>
        {projection.slice(cursor, from)}
        <mark ref={active && from === match.start ? activeRef : undefined} data-active={active ? "" : undefined}
          className={`rounded-sm bg-accent/25 text-fg${active ? " outline outline-2 outline-accent" : ""}`}>
          {projection.slice(from, to)}
        </mark>
      </Fragment>);
      cursor = to;
    }
    return <>{pieces}{projection.slice(cursor, end)}</>;
  }

  function draw(node: RenderNode) {
    switch (node.kind) {
      case "text": return highlight(node.start, node.end);
      case "para": return <p className="my-2">{children(node.children)}</p>;
      case "heading": {
        const Heading = `h${node.level}` as const;
        return <Heading className="mb-1 mt-3 text-base font-semibold">{children(node.children)}</Heading>;
      }
      case "list": return node.ordered
        ? <ol start={node.start} className="my-2 list-decimal ps-6">{children(node.children)}</ol>
        : <ul className="my-2 list-disc ps-6">{children(node.children)}</ul>;
      case "item": return <li>{children(node.children)}</li>;
      case "blockquote": return <blockquote className="my-2 rounded-md bg-card px-3 py-1 text-muted">{children(node.children)}</blockquote>;
      case "strong": return <strong>{children(node.children)}</strong>;
      case "em": return <em>{children(node.children)}</em>;
      case "del": return <del>{children(node.children)}</del>;
      case "hr": return <hr className="my-2 border-line" />;
      case "br": return <br />;
      case "literalBlock": return <p className="my-2 whitespace-pre-wrap">{draw(node.body)}</p>;
      case "codespan": return <code className="rounded-[6px] border border-line bg-ctl px-1 font-mono text-[13.5px]">
        <bdi dir="ltr">{draw(node.body)}</bdi>
      </code>;
      case "code": return <div className="my-2 rounded-md border border-line bg-panel">
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <bdi dir="ltr" className="text-xs text-muted">
            {node.lang && node.lang.length <= 20 && !spoofable(node.lang) ? node.lang : t("md.code_label")}
          </bdi>
          <CopyButton icon label={t("copy.code_label")} getText={() => node.text} beginCopy={beginCopy} />
        </div>
        <pre dir="ltr" className="overflow-x-auto p-3 font-mono text-[13.5px]" tabIndex={0}><code><bdi dir="ltr">{draw(node.body)}</bdi></code></pre>
      </div>;
      case "link": return <>{children(node.children)}<bdi dir="ltr" data-md="url" className="select-text text-muted">{draw(node.url)}</bdi></>;
      case "image": return <span data-md="image" className="flex items-baseline gap-1.5 text-muted">
        <Icon name="image-off" size={14} /><span>{t("md.image_hidden", { alt: "" })}{draw(node.alt)}</span>
      </span>;
      case "table": {
        const row = (cells: RenderNode[][], header: boolean) => cells.map((cell, i) => {
          const align = node.align[i];
          const cls = `px-3 py-2 ${align === "right" ? "text-right" : align === "center" ? "text-center" : "text-left"}`;
          return header ? <th key={i} scope="col" className={cls}>{children(cell)}</th>
            : <td key={i} className={`border-t border-line ${cls}`}>{children(cell)}</td>;
        });
        return <div role="region" aria-label={t("md.table_label")} tabIndex={0} className="my-2 overflow-x-auto rounded-md border border-line">
          <table className="w-full min-w-max">
            <thead className="bg-card"><tr>{row(node.header, true)}</tr></thead>
            <tbody>{node.rows.map((cells, i) => <tr key={i}>{row(cells, false)}</tr>)}</tbody>
          </table>
        </div>;
      }
    }
  }

  return <div data-md="reply">{children(nodes)}</div>;
}
