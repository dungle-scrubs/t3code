import {
  roomName,
  roomFileExtensions,
  validRoomFileName,
  validRoomFileText,
  type RoomCommand,
  type ConversationRoom,
  type RoomBrief,
} from "@t3tools/contracts/conversationRoom";
import { useGT } from "gt-react";
import { useState } from "react";
import { Button, InlineButton } from "../ui/button";
import { Textarea } from "../ui/textarea";

async function readSelection(files: File[], existing: readonly string[]) {
  const names = [...existing, ...files.map((f) => f.name)];
  if (
    names.length > 5 ||
    names.length !== new Set(names).size ||
    files.some((f) => f.size > 48000 || !validRoomFileName(f.name))
  )
    return null;
  try {
    const selected = await Promise.all(
      files.map(async (f) => ({ name: f.name, text: (await f.text()).trim() })),
    );
    return selected.every((f) => validRoomFileText(f.text)) ? selected : null;
  } catch {
    return null;
  }
}
export function RoomBriefEditor({
  room,
  act,
  close,
}: {
  room: ConversationRoom;
  act: (action: RoomCommand["action"]) => Promise<boolean>;
  close: () => void;
}) {
  const gt = useGT();
  const [brief, setBrief] = useState<RoomBrief>(
    room.brief ?? {
      objective: "",
      constraints: "",
      decisions: "",
      rejected: "",
      progress: "",
      questions: "",
    },
  );
  const [keep, setKeep] = useState(room.sources ?? []);
  const [add, setAdd] = useState<readonly { name: string; text: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");
  const usage = room.usage ?? [];
  const fields = {
    objective: gt`Objective`,
    constraints: gt`Constraints`,
    decisions: gt`Decisions and reasons`,
    rejected: gt`Rejected approaches and reasons`,
    progress: gt`Current state`,
    questions: gt`Open questions`,
  };
  return (
    <div className="space-y-2 border-t border-border pt-2 text-xs">
      <details>
        <summary className="cursor-pointer font-medium">{gt`Shared brief`}</summary>
        <fieldset
          disabled={loading || room.phase === "answer"}
          className="mt-2 flex min-w-0 flex-col gap-2"
        >
          <p className="text-muted-foreground">{gt`All current and future guests see this brief. Check automatic notes for missing decisions. Each section holds 2,000 characters.`}</p>
          {(Object.keys(fields) as (keyof RoomBrief)[]).map((key) => (
            <label key={key} className="space-y-1">
              <span>{fields[key]}</span>
              <Textarea
                rows={1}
                size="sm"
                maxLength={2000}
                value={brief[key]}
                onChange={(e) => setBrief({ ...brief, [key]: e.currentTarget.value })}
              />
            </label>
          ))}
          <p className="text-muted-foreground">{gt`Choose up to five non-sensitive text files, 12,000 characters each. T3 stores copies for this group and shares matching passages on request. Replace copies after edits.`}</p>
          {[...keep, ...add.map((f) => f.name)].map((name) => (
            <div className="flex items-center justify-between gap-2" key={name}>
              <span className="truncate">{name}</span>
              <InlineButton
                disabled={loading}
                onClick={() => {
                  setKeep(keep.filter((n) => n !== name));
                  setAdd(add.filter((f) => f.name !== name));
                  setProblem("");
                }}
              >{gt`Remove`}</InlineButton>
            </div>
          ))}
          <input
            type="file"
            className="w-full cursor-pointer text-xs file:me-2 file:cursor-pointer file:rounded-md file:bg-muted file:px-2 file:py-1"
            aria-label={gt`Select text files`}
            disabled={loading || keep.length + add.length >= 5}
            multiple
            accept={roomFileExtensions}
            onChange={async (e) => {
              const files = Array.from(e.currentTarget.files ?? []);
              e.currentTarget.value = "";
              setLoading(true);
              const selected = await readSelection(files, [...keep, ...add.map((f) => f.name)]);
              setLoading(false);
              if (selected) {
                setAdd([...add, ...selected]);
                setProblem("");
              } else
                setProblem(gt`Choose distinct, nonempty source or text files within the limits.`);
            }}
          />
          {problem && <p role="alert">{problem}</p>}
          <Button
            size="sm"
            disabled={loading || room.phase === "answer"}
            onClick={async () => {
              setLoading(true);
              const saved = await act({ type: "editBrief", brief, keep, add });
              setLoading(false);
              if (saved) close();
            }}
          >{gt`Save brief and files`}</Button>
        </fieldset>
      </details>
      {!!usage.length && (
        <details>
          <summary className="cursor-pointer">
            {gt`Last discussion`} · ≈
            {usage.reduce((total, c) => total + c.input + c.output, 0).toLocaleString()}{" "}
            {gt`tokens`}
          </summary>
          <p className="my-2 text-muted-foreground">{gt`Estimated input + output per call. Excludes the main answer, hidden reasoning and provider overhead.`}</p>
          {usage.map((call) => (
            <div key={call.turn} className="flex justify-between tabular-nums">
              <span>
                {roomName(call.alias)} ·{" "}
                {call.outcome === "LOOKUP"
                  ? gt`Lookup`
                  : call.outcome === "PASS"
                    ? gt`Passed`
                    : call.outcome === "INVALID"
                      ? gt`Invalid reply`
                      : gt`Reply`}
              </span>
              <span>
                {call.input} + {call.output}
              </span>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}
