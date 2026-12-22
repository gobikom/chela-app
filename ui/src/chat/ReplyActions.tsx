import { useTranslation } from "react-i18next";
import { iconButtonClasses } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { TipButton } from "../ui/Tooltip";
import { useCopy, type CopyResult } from "./CopyButton";

/**
 * The row under a finished reply (#467): Copy, and a place for more. It is out of sight until the pointer is over the reply or
 * focus is inside it (`group` on the message), and always there on a touch screen. It stays in the tab order while hidden, so
 * the first Tab into a reply shows it. The words and the toast say "Copied"; the icon is decoration.
 */
export function ReplyActions({ getText, beginCopy }: { getText: () => string; beginCopy: () => (result: CopyResult) => void }) {
  const { t } = useTranslation();
  const { copied, copy } = useCopy(getText, beginCopy);
  return (
    <div data-reply-actions className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none">
      <TipButton label={t("copy.reply_label")} side="above-start" aria-label={copied ? t("copy.copied") : t("copy.reply_label")}
        onActivate={copy} className={iconButtonClasses()}>
        <Icon name={copied ? "check" : "copy"} size={16} />
      </TipButton>
    </div>
  );
}
