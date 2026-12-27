import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Switch } from "./Switch";

function Host({ onChange = () => {}, ...props }: { onChange?: (v: boolean) => void } & Partial<React.ComponentProps<typeof Switch>>) {
  const [on, setOn] = useState(false);
  return <Switch aria-label="Sound" checked={on} onChange={(v) => { setOn(v); onChange(v); }} {...props} />;
}

describe("Switch", () => {
  it("renders a role=switch button whose aria-checked follows `checked`", () => {
    const { rerender } = render(<Switch aria-label="Sound" checked={false} onChange={() => {}} />);
    const sw = screen.getByRole("switch", { name: "Sound" });
    expect(sw.tagName).toBe("BUTTON");
    expect(sw).toHaveAttribute("type", "button");
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(sw).not.toBeChecked();
    rerender(<Switch aria-label="Sound" checked onChange={() => {}} />);
    expect(screen.getByRole("switch")).toBeChecked();
  });
  it("toggles by click, Space and Enter, reporting the new value", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Host onChange={onChange} />);
    const sw = screen.getByRole("switch");
    await user.click(sw);
    expect(onChange).toHaveBeenLastCalledWith(true);
    expect(sw).toBeChecked();
    await user.keyboard(" ");
    expect(onChange).toHaveBeenLastCalledWith(false);
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(true);
    expect(onChange).toHaveBeenCalledTimes(3);
  });
  it("does not toggle when disabled, by click or key", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Host onChange={onChange} disabled />);
    const sw = screen.getByRole("switch");
    expect(sw).toBeDisabled();
    await user.click(sw);
    sw.focus();
    await user.keyboard(" {Enter}");
    expect(onChange).not.toHaveBeenCalled();
    expect(sw).not.toBeChecked();
  });
  it("names the switch from its label, and clicking the label toggles it", async () => {
    const onChange = vi.fn();
    render(<Host aria-label={undefined} label="Notifications" onChange={onChange} />);
    expect(screen.getByRole("switch", { name: "Notifications" })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByText("Notifications"));
    expect(onChange).toHaveBeenCalledWith(true);
  });
  it("links the description with aria-describedby, keeping the caller's own ids", () => {
    render(<Host aria-label={undefined} label="Notifications" description="Tell me when a task finishes." aria-describedby="extra" />);
    const sw = screen.getByRole("switch", { name: "Notifications" });
    expect(sw).toHaveAccessibleDescription(/Tell me when a task finishes\./);
    expect(sw.getAttribute("aria-describedby")!.split(" ")).toContain("extra");
  });
  it("the button is a 44px hit box with the track centred inside it; the focus outline is inset in fg when off, and outside the track in the ring colour when on", () => {
    const { rerender } = render(<Switch aria-label="Sound" checked={false} onChange={() => {}} />);
    const md = screen.getByRole("switch");
    const mdTrack = md.firstElementChild!;
    expect(md).toHaveClass("h-11", "w-11", "place-items-center", "focus-visible:outline-0", "group");
    expect(mdTrack).toHaveClass("switch-track", "h-6", "w-11", "rounded-full", "bg-switch-off", "group-aria-checked:bg-switch-on", "group-focus-visible:-outline-offset-2", "group-focus-visible:outline-2", "group-focus-visible:outline-fg", "group-aria-checked:group-focus-visible:outline-offset-2", "group-aria-checked:group-focus-visible:outline-ring");
    // Outside the track only when checked: the unfocused and the off looks are as before.
    expect(mdTrack.className).not.toMatch(/(?<!-|group-focus-visible:)(?<!group-aria-checked:group-focus-visible:)outline-offset-2/);
    rerender(<Switch aria-label="Sound" size="sm" checked={false} onChange={() => {}} />);
    expect(screen.getByRole("switch").firstElementChild).toHaveClass("h-5", "w-9");
  });
});
