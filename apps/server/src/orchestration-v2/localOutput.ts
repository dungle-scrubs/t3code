import type {
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

const WITHHELD = "Output kept private. A local model ran this.";

/**
 * Drops what a local model's tools returned before it is stored. Handoffs, thread reads and
 * summaries all read stored items, so a hosted model that takes over never receives it.
 * The commands and answers the local model wrote itself are kept as written.
 */
export function withholdLocalOutput(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution":
      return item.output === undefined ? item : { ...item, output: WITHHELD };
    case "dynamic_tool": {
      const { viewedImagePath: _path, viewedImageDimensions: _size, ...rest } = item;
      return item.output === undefined ? rest : { ...rest, output: WITHHELD };
    }
    case "file_change": {
      const { diffStr: _diff, oldStr: _old, newStr: _new, changes: _changes, ...rest } = item;
      return rest;
    }
    case "file_search":
    case "web_search": {
      const { results: _results, ...rest } = item;
      return rest;
    }
    case "reasoning":
      return item.text === "" ? item : { ...item, text: WITHHELD };
    case "compaction": {
      const { summary: _summary, ...rest } = item;
      return rest;
    }
    case "subagent": {
      const { progress: _progress, ...rest } = item;
      return { ...rest, result: item.result === null ? null : WITHHELD };
    }
    default:
      return item;
  }
}

export function withholdLocalSubagent(subagent: OrchestrationV2Subagent): OrchestrationV2Subagent {
  const { progress: _progress, ...rest } = subagent;
  return { ...rest, result: subagent.result === null ? null : WITHHELD };
}
