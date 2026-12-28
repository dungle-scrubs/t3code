import { create } from "zustand";

export const useRoomInvite = create<{ threadKey: string | null }>(() => ({ threadKey: null }));
export function showRoomInvite(threadKey: string | null) {
  useRoomInvite.setState({ threadKey });
}
