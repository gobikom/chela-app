import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import en from "./i18n/en.json";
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

  it("the single-task page offers no Chat history anywhere: no Settings tab, no palette entry and no Recent link (#492)", async () => {
    const { open } = stub();
    const user = userEvent.setup();
    render(<App token="tok" open={open} />);
    expect(screen.queryByRole("button", { name: en["rail.recent_import"] })).toBeNull();
    expect(screen.queryByRole("button", { name: "Recent" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.queryByRole("tab", { name: en["settings.tab.history"] })).toBeNull();
    expect(screen.getAllByRole("tab").length).toBeGreaterThan(2);
    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.keyboard("chat history");
    expect(screen.queryByRole("option", { name: /Chat history/ })).toBeNull();
  });
});
