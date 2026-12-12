/**
 * Whether the card offers chela's `action` behind "Show the actual command" (Q1 = A, #260: that text is the thing
 * being consented to, not diagnostics; a scoped rule #21 exception for this card's command text only). It is offered
 * for masked and unmasked asks alike: the bridge refuses any chela below 1.50.0, which denies an ask it cannot show
 * in full (chela#1253). The same `actionView` guards apply to both. `false` is
 * fallback F1: no disclosure, the card keeps its fixed title, caution line, Deny line and the two buttons. `reason`
 * and the tool string are never shown either way. Its own module so the browser tests can follow it.
 */
export const SHOW_APPROVAL_DETAILS = true;
