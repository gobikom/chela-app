import type { ReactNode } from "react";
import { FOCUS_INSET } from "./Button";
import { Icon } from "./icons";
import { IconButton } from "./IconButton";

// A file by name, in a list (`li`): rounded-md, a line-subtle edge on `bg`. A `tag` marks a limit of this file: a warn
// label and the alert glyph, so it is never colour alone. With `onRemove` it ends in an IconButton (`removeLabel` names
// the file). The name is user data: isolated in a `bdi`, cut in the middle so the extension stays (a right-to-left one
// at its end), whole in `title`. The cut pieces are for sight only: screen readers and a copy get the name once.
type Props = {
  name: string;
  tag?: string;
  picture?: boolean;
  gone?: string;
  detail?: string;
  onPreview?: (opener: HTMLButtonElement) => void;
  previewLabel?: string;
  thumbnail?: string;
  onThumbnailError?: () => void;
} & ({ onRemove: () => void; removeLabel: string } | { onRemove?: undefined; removeLabel?: never });

// Whole letters with their marks (Thai, emoji), so a cut never splits one.
const letters = (text: string): string[] => Array.from(new Intl.Segmenter().segment(text), (part) => part.segment);

// Cut into two boxes, right-to-left letters would be reordered on their own. So the end that stays never holds one, and a
// name that starts right to left, or ends so, is one run, cut at its end.
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/** Whether the first letter that gives the chip its direction is right-to-left (`dir="auto"`). */
function startsRightToLeft(name: string): boolean {
  const first = /[\p{L}]/u.exec(name)?.[0];
  return first !== undefined && RIGHT_TO_LEFT.test(first);
}

/** `name` as the part that may be cut and the end that stays: the last four letters before the extension, and it. */
function ends(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 && name.length - dot <= 16 ? dot : name.length;
  const before = letters(name.slice(0, stem));
  let keep = before.slice(-4);
  for (let at = keep.length - 1; at >= 0; at--) if (RIGHT_TO_LEFT.test(keep[at]!)) { keep = keep.slice(at + 1); break; }
  return [before.slice(0, before.length - keep.length).join(""), keep.join("") + name.slice(stem)];
}

const CONTENT = "flex min-w-0 items-center gap-1.5 ps-2 pe-2";

export function FileChip({ name, tag, picture, gone, detail, onRemove, removeLabel, onPreview, previewLabel, thumbnail, onThumbnailError }: Props) {
  const [head, tail] = ends(name);
  const warning = gone ?? tag;
  const content = (
    <>
      {picture ? (
        <span className={`grid size-6 shrink-0 place-items-center overflow-hidden rounded-sm bg-ctl ${warning ? "text-warn" : "text-muted"}`}>
          {thumbnail && gone === undefined ? <img src={thumbnail} alt="" className="size-full object-cover" onError={onThumbnailError} />
            : <Icon name={gone ? "image-off" : "image"} size={14} />}
        </span>
      ) : (
        <span className={warning ? "shrink-0 text-warn" : "shrink-0 text-muted"}><Icon name={warning ? "alert" : "doc"} size={14} /></span>
      )}
      <span className="min-w-0">
        {startsRightToLeft(name) || tail === "" || RIGHT_TO_LEFT.test(tail) ? <bdi dir="auto" title={name} className="block min-w-0 truncate">{name}</bdi> : (
          <bdi dir="auto" title={name} className="relative flex min-w-0 whitespace-pre">
            <span className="sr-only">{name}</span>
            <span aria-hidden="true" className="min-w-0 select-none truncate">{head}</span>
            <span aria-hidden="true" data-file-end="" className="max-w-full shrink-0 select-none truncate">{tail}</span>
          </bdi>
        )}
      </span>
      {detail && <span dir="auto" className="min-w-0 shrink-0 whitespace-nowrap text-xs text-muted">{detail}</span>}
      {warning && <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-warn">{warning}</span>}
    </>
  );
  return (
    <li data-file data-file-gone={gone === undefined ? undefined : true} className={`inline-flex min-h-8 max-w-full items-center rounded-md border border-line-subtle bg-bg text-12.5 text-fg ${onRemove ? "pe-0.5" : ""}`}>
      {onPreview && gone === undefined ? (
        <button type="button" aria-label={previewLabel} aria-haspopup="dialog" onClick={(event) => { event.currentTarget.focus(); onPreview(event.currentTarget); }}
          className={`${CONTENT} flex-1 self-stretch rounded-md text-start hover:bg-ctl-h ${FOCUS_INSET}`}>
          {content}
        </button>
      ) : <span className={CONTENT}>{content}</span>}
      {onRemove && (
        <IconButton data-file-remove aria-label={removeLabel} onClick={onRemove}>
          <Icon name="x" size={12} />
        </IconButton>
      )}
    </li>
  );
}

/** A live sent picture. Give the button a bounded frame before the image finishes loading. */
export function SentPictureTile({ width, height, src, label, name, loading, onLoad, onError, onPreview }: {
  width: number; height: number; src?: string; label: string; name: string; loading: ReactNode;
  onLoad: () => void; onError: () => void; onPreview: (opener: HTMLButtonElement) => void;
}) {
  return (
    <li data-file className="max-w-full basis-full">
      <button type="button" aria-label={label} aria-haspopup="dialog" title={name}
        onClick={(event) => { event.currentTarget.focus(); onPreview(event.currentTarget); }}
        className={`relative grid max-w-full place-items-center overflow-hidden rounded-md border border-line-subtle bg-bg hover:bg-ctl-h ${FOCUS_INSET}`}
        style={{ aspectRatio: `${width} / ${height}`, width: Math.min(512, Math.max(128, 352 * width / height)), maxHeight: "22rem" }}>
        {loading}
        {src && <img src={src} alt="" onLoad={onLoad} onError={onError} className="absolute inset-0 size-full object-contain" />}
      </button>
    </li>
  );
}
