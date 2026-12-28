import { Icon } from "./icons";
import { IconButton } from "./IconButton";

// A file by name, in a list (`li`): rounded-md, a line-subtle edge on `bg`. A `tag` marks a limit of this file: a warn
// label and the alert glyph, so it is never colour alone. With `onRemove` it ends in an IconButton (`removeLabel` names
// the file). The name is user data: isolated in a `bdi`, cut in the middle so the extension stays (a right-to-left one
// at its end), whole in `title`. The cut pieces are for sight only: screen readers and a copy get the name once.
type Props = { name: string; tag?: string } & ({ onRemove: () => void; removeLabel: string } | { onRemove?: undefined; removeLabel?: undefined });

// Whole letters with their marks (Thai, emoji), so a cut never splits one.
const letters = (text: string): string[] => Array.from(new Intl.Segmenter().segment(text), (part) => part.segment);

// A name with any right-to-left letter is one run: cut into two boxes, its parts would be reordered on their own.
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/** `name` as the part that may be cut and the end that stays: the last four letters before the extension, and it. */
function ends(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 && name.length - dot <= 16 ? dot : name.length;
  const before = letters(name.slice(0, stem));
  const tail = before.slice(-4).join("") + name.slice(stem);
  return [before.slice(0, -4).join(""), tail];
}

export function FileChip({ name, tag, onRemove, removeLabel }: Props) {
  const [head, tail] = ends(name);
  return (
    <li data-file className={`inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md border border-line-subtle bg-bg ps-2 text-12.5 text-fg ${onRemove ? "pe-0.5" : "pe-2"}`}>
      <span className={tag ? "shrink-0 text-warn" : "shrink-0 text-muted"}><Icon name={tag ? "alert" : "doc"} size={14} /></span>
      {RIGHT_TO_LEFT.test(name) ? <bdi dir="auto" title={name} className="min-w-0 truncate">{name}</bdi> : (
        <bdi dir="auto" title={name} className="relative flex min-w-0 whitespace-pre">
          <span className="sr-only">{name}</span>
          <span aria-hidden="true" className="min-w-0 select-none truncate">{head}</span>
          <span aria-hidden="true" data-file-end="" className="max-w-full shrink-0 select-none truncate">{tail}</span>
        </bdi>
      )}
      {tag && <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-warn">{tag}</span>}
      {onRemove && (
        <IconButton data-file-remove aria-label={removeLabel} onClick={onRemove}>
          <Icon name="x" size={12} />
        </IconButton>
      )}
    </li>
  );
}
