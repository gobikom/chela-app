import { Fragment, type ReactNode } from "react";
import type { AddOutcome, Refusal } from "../bridge/connectors";

const MARK = "\u2063";

/**
 * Renders a fixed i18n sentence that holds `{{name}}` with the user-written connector name inside `<bdi dir="ltr">`, so a name never
 * reorders the text around it (rule #21). Pass `t(key, { name: NAME_SLOT })`.
 */
export const NAME_SLOT = MARK;
export function withName(sentence: string, name: string): ReactNode {
  const parts = sentence.split(MARK);
  return parts.map((part, index) => (
    <Fragment key={index}>
      {index > 0 && <bdi dir="ltr" className="font-mono">{name}</bdi>}
      {part}
    </Fragment>
  ));
}

/** The fixed line for a refusal that has no other meaning. */
export function refusalKey(refusal: Refusal): string {
  return refusal === "busy" ? "connectors.err_busy" : refusal === "unavailable" ? "connectors.err_unavailable" : "connectors.add.err_failed";
}

/** The body of the "chela couldn't add this connector" notice, by outcome. */
export function addErrorKey(outcome: Exclude<AddOutcome, "added" | "exists">): string {
  switch (outcome) {
    case "rejected": return "connectors.add.err_rejected";
    case "file_problem": return "connectors.add.err_file";
    case "unconfirmed": return "connectors.unconfirmed";
    case "denied": return "connectors.add.denied";
    case "too_long": return "connectors.add.too_long";
    case "invalid": return "connectors.add.err_invalid";
    default: return refusalKey(outcome);
  }
}
