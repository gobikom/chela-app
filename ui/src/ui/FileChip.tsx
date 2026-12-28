import { Icon } from "./icons";
import { IconButton } from "./IconButton";

// A file by name, in a list (`li`): rounded-md, a line-subtle edge on `bg`. A `tag` marks a limit of this file: a warn
// label and the alert glyph, so it is never colour alone. With `onRemove` it ends in an IconButton (`removeLabel` names
// the file). The name is user data: isolated in a `bdi`, truncated, whole in `title`.
type Props = { name: string; tag?: string } & ({ onRemove: () => void; removeLabel: string } | { onRemove?: undefined; removeLabel?: undefined });

export function FileChip({ name, tag, onRemove, removeLabel }: Props) {
  return (
    <li data-file className={`inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md border border-line-subtle bg-bg ps-2 text-12.5 text-fg ${onRemove ? "pe-0.5" : "pe-2"}`}>
      <span className={tag ? "shrink-0 text-warn" : "shrink-0 text-muted"}><Icon name={tag ? "alert" : "doc"} size={14} /></span>
      <bdi dir="auto" title={name} className="block min-w-0 truncate">{name}</bdi>
      {tag && <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-warn">{tag}</span>}
      {onRemove && (
        <IconButton data-file-remove aria-label={removeLabel} onClick={onRemove}>
          <Icon name="x" size={12} />
        </IconButton>
      )}
    </li>
  );
}
