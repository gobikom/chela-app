# S0 adapter findings

- The pinned OpenCode web UI (`10728d5a`) uses `session.execution.failed` (V2), not the V1 `session.error`. A rejected prompt or interrupt is reported asynchronously: the HTTP response only confirms the write to chela. On SSE lag the adapter closes that stream; the active session reconnect path refreshes messages and permissions. Browser verification remains S0-C.
- OpenCode's Add Server dialog persists the per-run password in browser localStorage. For the spike, use a private or throwaway browser profile, never export its storage, and restart the adapter to invalidate the old password. The product React UI must keep credentials in memory or use an OS keychain, never localStorage.
