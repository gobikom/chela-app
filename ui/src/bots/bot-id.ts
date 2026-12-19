/** A new bot's id: a lowercased UUID, 36 characters of `[a-z0-9-]` (the bridge's rule for a stored id). */
export const newBotId = (): string => crypto.randomUUID().toLowerCase();
