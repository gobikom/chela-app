/** The revision a fixture snapshot carries when a test does not choose one (any 16 lowercase hex digits). */
export const FIXTURE_REVISION = "0000000000000001";

/**
 * A scripted WebSocket stand-in: tests push frames with `frame()` and read what the UI sent from `sent`.
 *
 * It behaves like the carrier in two ways the client depends on (#369): a snapshot that shows `preferences` or `bots`
 * carries its revision (a default one when the test gives none), and a `result` frame is followed by the current
 * snapshot frame. A test that scripts either ordering itself sets `manual = true`.
 */
export class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  sent: string[] = [];
  closed = false;
  /** Deliver frames exactly as given: no default revisions, no snapshot after a result. */
  manual = false;
  private snapshot: object | null = null;
  send(value: string) { this.sent.push(value); }
  close() { this.closed = true; this.onclose?.(); }
  frame(value: object) {
    const input = value as Record<string, unknown>;
    if (this.manual) {
      this.deliver(value);
      return;
    }
    if (input.type === "snapshot") {
      const next: Record<string, unknown> = { ...input };
      if ("preferences" in next && !("preferences_revision" in next)) next.preferences_revision = FIXTURE_REVISION;
      if ("bots" in next && !("bots_revision" in next)) next.bots_revision = FIXTURE_REVISION;
      this.snapshot = next;
      this.deliver(next);
      return;
    }
    this.deliver(value);
    if (input.type === "result" && this.snapshot) this.deliver(this.snapshot);
  }
  private deliver(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}
