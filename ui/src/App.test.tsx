import { render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import "./i18n";
import { App } from "./App";

function stub() {
  const sockets: { url: string; protocols: string[]; close: ReturnType<typeof vi.fn> }[] = [];
  const open = (url: string, protocols: string[]) => {
    const ws = { url, protocols, close: vi.fn(), send: vi.fn(), readyState: 0 };
    sockets.push(ws);
    return ws as unknown as WebSocket;
  };
  return { sockets, open };
}

describe("App", () => {
  it("B9: under StrictMode keeps one live socket with the token and no no-token note", () => {
    const { sockets, open } = stub();
    const view = render(
      <StrictMode>
        <App token="tok" open={open} />
      </StrictMode>,
    );
    const live = sockets.filter((s) => s.close.mock.calls.length === 0);
    expect(live).toHaveLength(1);
    expect(live[0]!.protocols).toEqual(["chela.v1.tok"]);
    expect(screen.queryByText(/Open chela from the link/)).toBeNull();
    view.unmount();
    expect(sockets.every((s) => s.close.mock.calls.length > 0)).toBe(true);
  });

  it("B10: no token shows the note and opens no socket", () => {
    const { sockets, open } = stub();
    render(<App token={null} open={open} />);
    expect(screen.getByText(/Open chela from the link/)).toBeInTheDocument();
    expect(sockets).toHaveLength(0);
  });
});
