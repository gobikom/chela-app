import type { HTMLAttributes } from "react";
import { Icon } from "./icons";

// Where files being dragged would land: rounded-xl, a 2px dashed ring edge on `bg`, an icon, a title and one line of
// detail. It states what a drop does; it takes no events of its own. `className` is layout only (position, size).
export function DropSurface({ title, hint, className = "", ...rest }: Omit<HTMLAttributes<HTMLDivElement>, "title" | "children"> & { title: string; hint?: string }) {
  return (
    <div {...rest} className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-ring bg-bg px-4 text-center ${className}`}>
      <span className="text-accent-t"><Icon name="import" size={28} /></span>
      <p className="m-0 text-base font-semibold text-fg">{title}</p>
      {hint && <p className="m-0 text-13 text-muted">{hint}</p>}
    </div>
  );
}
