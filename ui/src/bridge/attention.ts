import { useEffect, useRef, useState } from "react";
import { useOwner, useOwnerStore } from "./owner";
import type { State } from "./store";

/** What a task wants from the user, most urgent first. `null`: nothing. */
export type Attention = "approval" | "problem" | "reply";
export type Unseen = Exclude<Attention, "approval">;

type Waiting = Pick<State, "stopped" | "connection" | "approvalStatus" | "running" | "pendingApprovals">;

/**
 * Whether chela is waiting on an approval. A bridge that sends `approval_status` is the only source (it survives a
 * reconnect, needs no running turn here and starts none); an older bridge falls back to the live approval events of
 * a running turn. Shared by Chat and the tab marker so the two cannot drift.
 */
export function approvalWaiting(s: Waiting, interactive: boolean): boolean {
  return interactive && s.stopped === null && s.connection === "open" &&
    (s.approvalStatus ?? (s.running && s.pendingApprovals.length > 0));
}

/** Approval wins; otherwise the unseen marker (a problem outranks a reply). */
export function attentionOf(waiting: boolean, unseen: Unseen | null): Attention | null {
  return waiting ? "approval" : unseen;
}

type Ends = Pick<State, "stopped" | "lastEnd">;

/**
 * What one store frame raised: a turn that ended cleanly is a `reply`; one that ended badly, or the agent stopping, is a
 * `problem`; anything else is `null`. Shared by the tab marker and the background notifier (#277) so the two cannot
 * drift.
 */
export function attentionEdge(now: Ends, before: Ends): Unseen | null {
  const stoppedNow = now.stopped !== null && before.stopped === null;
  const endedNow = now.lastEnd !== null && now.lastEnd !== before.lastEnd;
  if (!stoppedNow && !endedNow) return null;
  return stoppedNow || now.lastEnd !== "clean" ? "problem" : "reply";
}

/**
 * One task's attention for the mounted owner. Approval shows while chela waits, even on screen (it is a state).
 * `problem` / `reply` are unseen markers: set only when a turn ends or the agent stops while the task is not
 * visible, cleared as soon as it is.
 */
export function useTaskAttention(visible: boolean, interactive: boolean): Attention | null {
  return useTaskAttentionDetail(visible, interactive).attention;
}

/** `useTaskAttention` plus the unseen marker on its own, so an approval and an unseen reply can both be known (the Bots unread count). */
export function useTaskAttentionDetail(visible: boolean, interactive: boolean): { attention: Attention | null; unseen: Unseen | null } {
  const waiting = useOwner((s) => approvalWaiting(s, interactive));
  const store = useOwnerStore();
  const [unseen, setUnseen] = useState<Unseen | null>(null);
  const onScreen = useRef(visible);
  onScreen.current = visible;
  // Subscribe to the store itself, not to rendered values: two frames in one render batch (a turn that starts and
  // ends at once) must still count as an end.
  useEffect(() => store.subscribe((now, before) => {
    if (onScreen.current) return;
    const next = attentionEdge(now, before);
    if (next === null) return;
    setUnseen((current) => (current === "problem" ? current : next));
  }), [store]);
  useEffect(() => { if (visible) setUnseen(null); }, [visible]);
  return { attention: attentionOf(waiting, unseen), unseen };
}
