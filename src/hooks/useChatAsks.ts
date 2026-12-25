import { useShallow } from "zustand/react/shallow";
import { useAgentSessionStore } from "#store/agent-sessions";

/** What became in this window's agent chats of the permission requests they hold, one map per chat (`AgentTranscript.asks`). */
export function useChatAsks(): readonly ReadonlyMap<number, number | null>[] {
  return useAgentSessionStore(
    useShallow((s) => Array.from(s.transcripts.values(), ({ asks }) => asks)),
  );
}
