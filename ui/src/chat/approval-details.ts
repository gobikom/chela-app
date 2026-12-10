/**
 * Whether the card offers chela's masked `action` behind "Show the actual command" (Q1 = B: that text is the thing
 * being consented to, chela's own display copy with secrets masked, not diagnostics). It is offered only for an ask
 * the bridge flags `action_masked`; any other ask gets a fixed "details aren't available" line instead. `false` is
 * fallback F1: no disclosure, the card keeps its fixed title, caution line, Deny line and the two buttons. `reason`
 * and the tool string are never shown either way. Its own module so the browser tests can follow it.
 */
export const SHOW_APPROVAL_DETAILS = true;
