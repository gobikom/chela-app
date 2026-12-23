import { useChatHistoryTab } from "../layout/AppShell";

/** Stands in for the deck in a bare AppShell test: registers that this workspace offers Settings › Chat history (#492). */
export function OffersHistory() {
  useChatHistoryTab(true);
  return null;
}
