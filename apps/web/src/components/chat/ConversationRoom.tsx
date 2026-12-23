import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { ThreadDiscussion } from "./ThreadDiscussion";
import type { RoomCommand, RoomRoute } from "@t3tools/contracts/conversationRoom";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { toastManager } from "../ui/toast";

type Props = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  providers: readonly ServerProvider[];
  enabled: boolean;
  lead: RoomRoute;
  mention: (name: string) => void;
  children: ReactNode;
  open: boolean;
  close: () => void;
};

export function ConversationRoom(
  props: Props & { anchor: string | null; busy: boolean; editing: boolean; show: () => void },
) {
  const { environmentId, threadId } = props;
  const update = useUpdateEnvironmentSettings(environmentId);
  const gt = useGT();
  const resolve = useMessages();
  const allowed = useAtomValue(serverEnvironment.roomCommand.permissionAtom(environmentId));
  const { data, error } = useEnvironmentQuery(
    allowed && props.enabled
      ? serverEnvironment.roomLive({ environmentId, input: { threadId } })
      : null,
  );
  const command = useAtomCommand(serverEnvironment.roomCommand, { reportFailure: false });
  const [problem, setProblem] = useState("");
  const room = data?.room;
  const act = async (action: RoomCommand["action"]) => {
    const result = await command({
      environmentId,
      input: {
        threadId,
        version: room?.version ?? 0,
        action,
        ...(data?.consent ? { consent: data.consent } : {}),
      },
    });
    if (result._tag === "Failure") {
      const message = atomCommandFailureMessage(result, resolve);
      if (action.type === "joinThread") {
        toastManager.add({
          type: "error",
          title: gt`Could not invite the model`,
          description: message,
        });
      } else {
        setProblem(message);
      }
      return false;
    }
    setProblem("");
    return true;
  };
  return (
    <ThreadDiscussion
      value={
        allowed && props.enabled && data
          ? {
              room: room ?? null,
              responding: data.responding === true,
              needsConfirmation: data.needsConfirmation === true,
              anchor: props.anchor,
              mention: props.mention,
              primary: { instanceId: props.lead.instanceId, model: props.lead.model },
              providers: props.providers,
              accounts: data.accounts,
              localCandidates: data.localCandidates ?? [],
              replay: data.replay,
              busy: props.busy,
              editing: props.editing,
              open: props.open,
              setOpen: (open) => (open ? props.show() : props.close()),
              problem: problem || error || "",
              act,
              updateFavorites: (favoriteDiscussionGroups) => update({ favoriteDiscussionGroups }),
            }
          : null
      }
    >
      {props.children}
    </ThreadDiscussion>
  );
}
