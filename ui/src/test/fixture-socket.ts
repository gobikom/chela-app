/** A scripted WebSocket stand-in: tests push frames with `frame()` and read what the UI sent from `sent`. */
export class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  sent: string[] = [];
  closed = false;
  send(value: string) { this.sent.push(value); }
  close() { this.closed = true; this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}
