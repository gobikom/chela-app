const TASK_LIMIT = 2;
const SNAPSHOT_LIMIT = 1024;
const ID = /^[a-f0-9]{16}$/;

declare const taskIdBrand: unique symbol;
export type TaskId = string & { readonly [taskIdBrand]: true };
const phases = ["starting", "ready", "stopped", "closing", "unconfirmed", "failed", "failed_unconfirmed"] as const;
export type TaskPhase = (typeof phases)[number];
export type ManagedTask = {
  task: TaskId;
  request: TaskId | null;
  phase: TaskPhase;
};
export type ManagementEvent =
  | { type: "snapshot"; tasks: ManagedTask[]; startupFailures: TaskId[] }
  | { type: "result"; operation: "create" | "close"; id: TaskId; disposition: Disposition }
  | { type: "rejected"; reason: "invalid" | "busy" };

const dispositions = ["accepted", "duplicate", "denied", "unknown"] as const;
type Disposition = typeof dispositions[number];

function toId(value: unknown): TaskId | null {
  return typeof value === "string" && value.length === 16 && ID.test(value)
    ? (value as TaskId)
    : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function row(value: unknown): ManagedTask | null {
  const input = record(value);
  if (!input || Object.keys(input).length !== 3) return null;
  const task = toId(input.task);
  const request = input.request === null ? null : toId(input.request);
  const phase = phases.find((phase) => phase === input.phase);
  if (!task || (input.request !== null && !request) || !phase) return null;
  return { task, request, phase };
}

function failureIds(value: unknown): TaskId[] | null {
  // Older publishers use a scalar. The two-ID form is ordered oldest first.
  if (!Array.isArray(value)) {
    const id = toId(value);
    return id ? [id] : null;
  }
  if (value.length !== 2) return null;
  const first = toId(value[0]);
  const second = toId(value[1]);
  return first && second && first !== second ? [first, second] : null;
}

export function managementEvent(raw: string): ManagementEvent | null {
  if (raw.length > SNAPSHOT_LIMIT) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const input = record(data);
  if (!input) return null;
  if (input.type === "result" && Object.keys(input).length === 4) {
    const operation = input.operation;
    const id = toId(input.id);
    const disposition = dispositions.find((value) => value === input.disposition);
    if ((operation === "create" || operation === "close") && id && disposition) {
      return { type: "result", operation, id, disposition };
    }
    return null;
  }
  const keys = Object.keys(input).length;
  if (input.type === "rejected" && keys === 2 && (input.reason === "invalid" || input.reason === "busy")) {
    return { type: "rejected", reason: input.reason };
  }
  if (input.type !== "snapshot" || !Array.isArray(input.tasks) || input.tasks.length > TASK_LIMIT) {
    return null;
  }
  const startupFailures = Object.hasOwn(input, "failed") ? failureIds(input.failed) : [];
  if (!startupFailures || keys !== (startupFailures.length ? 3 : 2)) return null;
  const tasks: ManagedTask[] = [];
  for (const value of input.tasks as unknown[]) {
    const task = row(value);
    if (!task || tasks.some((existing) => existing.task === task.task || existing.request === task.request)) {
      return null;
    }
    tasks.push(task);
  }
  return { type: "snapshot", tasks, startupFailures };
}

type LocalAddress = Pick<Location, "protocol" | "hostname" | "port">;

function desktopOrigin(address: LocalAddress): string | null {
  const { protocol, hostname, port } = address;
  if (
    protocol !== "http:" ||
    (hostname !== "127.0.0.1" && hostname !== "localhost") ||
    !/^[1-9][0-9]{0,4}$/.test(port) ||
    Number(port) > 65535
  ) return null;
  return `ws://${hostname}:${port}`;
}

export function managementSocket(address: LocalAddress = window.location): string | null {
  const origin = desktopOrigin(address);
  return origin && `${origin}/manage`;
}

export function taskSocket(value: unknown, address: LocalAddress = window.location): string | null {
  const origin = desktopOrigin(address);
  const task = toId(value);
  return origin && task ? `${origin}/task/${task}/ws` : null;
}
