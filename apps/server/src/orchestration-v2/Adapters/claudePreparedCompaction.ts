import { field } from "../unknownField.ts";

// Reads Claude Code's undocumented session transcript. Anything this does not recognize makes
// the callers give up, so a format change falls back to a blocking /compact instead of losing turns.

const CHAIN_TYPES: ReadonlySet<unknown> = new Set(["user", "assistant", "attachment", "system"]);

type Entry = object;

const uuidOf = (entry: Entry) => {
  const uuid = field(entry, "uuid");
  return typeof uuid === "string" ? uuid : undefined;
};

const isChainEntry = (entry: Entry) =>
  uuidOf(entry) !== undefined &&
  CHAIN_TYPES.has(field(entry, "type")) &&
  field(entry, "isSidechain") !== true;

const isCompactionEntry = (entry: Entry) =>
  (field(entry, "type") === "system" && field(entry, "subtype") === "compact_boundary") ||
  field(entry, "isCompactSummary") === true;

// A tool result, or an assistant message that ended without calling a tool. A cut inside a tool
// call makes the summary report that step as failed.
const isCompletedEntry = (entry: Entry) => {
  const message = field(entry, "message");
  const content = field(message, "content");
  if (field(entry, "type") === "user") {
    return (
      Array.isArray(content) && content.some((block) => field(block, "type") === "tool_result")
    );
  }
  const stopReason = field(message, "stop_reason");
  return (
    field(entry, "type") === "assistant" &&
    typeof stopReason === "string" &&
    stopReason !== "tool_use"
  );
};

/** The transcript's entries, or undefined when a line other than a half-written last one is not JSON. */
function parseTranscript(text: string): ReadonlyArray<Entry> | undefined {
  const lines = text.split("\n");
  const entries: Array<Entry> = [];
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      if (lines.slice(index + 1).every((rest) => rest.trim() === "")) break;
      return undefined;
    }
    if (typeof entry !== "object" || entry === null) return undefined;
    entries.push(entry);
  }
  return entries;
}

/** The active branch from its first entry to the newest one, following `parentUuid`. */
function activeChain(entries: ReadonlyArray<Entry>): ReadonlyArray<Entry> | undefined {
  const byUuid = new Map<string, Entry>();
  let head: Entry | undefined;
  for (const entry of entries) {
    if (!isChainEntry(entry)) continue;
    byUuid.set(uuidOf(entry)!, entry);
    head = entry;
  }
  const chain: Array<Entry> = [];
  for (let entry = head; entry !== undefined;) {
    chain.push(entry);
    if (chain.length > byUuid.size) return undefined;
    const parent = field(entry, "parentUuid");
    if (parent === null) break;
    if (typeof parent !== "string") return undefined;
    entry = byUuid.get(parent);
    if (entry === undefined) return undefined;
  }
  return chain.reverse();
}

const compactedAfter = (entries: ReadonlyArray<Entry>, uuid: string) => {
  const index = entries.findIndex((entry) => uuidOf(entry) === uuid);
  return index < 0 || entries.slice(index + 1).some(isCompactionEntry);
};

/** The newest completed entry on the session's active branch, the point to copy it at. */
export function claudeCompactionCutPoint(transcript: string): string | undefined {
  const entries = parseTranscript(transcript);
  const chain = entries === undefined ? undefined : activeChain(entries);
  if (entries === undefined || chain === undefined) return undefined;
  const cut = chain.findLast(isCompletedEntry);
  const cutUuid = cut === undefined ? undefined : uuidOf(cut);
  return cutUuid === undefined || compactedAfter(entries, cutUuid) ? undefined : cutUuid;
}

/**
 * The lines that append the source's work after `cutPoint` to the compacted copy, or undefined
 * when the source no longer continues from the cut (compacted, rewound) or an entry is not one
 * this understands. Each appended entry is re-chained after the copy's newest entry and records
 * the source entry it came from, as Claude's own fork does.
 */
export function claudePreparedCompactionTail(input: {
  readonly source: string;
  readonly copy: string;
  readonly sourceSessionId: string;
  readonly copySessionId: string;
  readonly cutPoint: string;
  readonly newUuid: () => string;
}): ReadonlyArray<string> | undefined {
  const sourceEntries = parseTranscript(input.source);
  const copyEntries = parseTranscript(input.copy);
  const sourceChain = sourceEntries === undefined ? undefined : activeChain(sourceEntries);
  if (sourceEntries === undefined || copyEntries === undefined || sourceChain === undefined) {
    return undefined;
  }
  const cutIndex = sourceChain.findIndex((entry) => uuidOf(entry) === input.cutPoint);
  if (cutIndex < 0 || compactedAfter(sourceEntries, input.cutPoint)) return undefined;
  const copiedCut = copyEntries.findLastIndex(
    (entry) => field(field(entry, "forkedFrom"), "messageUuid") === input.cutPoint,
  );
  if (copiedCut < 0 || !copyEntries.slice(copiedCut + 1).some(isCompactionEntry)) return undefined;
  const copyHead = copyEntries.findLast(isChainEntry);
  let parentUuid = copyHead === undefined ? undefined : uuidOf(copyHead);
  if (parentUuid === undefined) return undefined;

  const tail = sourceChain.slice(cutIndex + 1);
  const copiedUuids = new Map<string, string>();
  const lines: Array<string> = [];
  for (const entry of tail) {
    if (field(entry, "sessionId") !== input.sourceSessionId) return undefined;
    const sourceUuid = uuidOf(entry)!;
    const uuid = input.newUuid();
    copiedUuids.set(sourceUuid, uuid);
    const {
      logicalParentUuid: _logicalParent,
      sourceToolAssistantUUID,
      ...rest
    } = entry as Record<string, unknown>;
    const toolAssistant =
      typeof sourceToolAssistantUUID === "string"
        ? copiedUuids.get(sourceToolAssistantUUID)
        : undefined;
    lines.push(
      JSON.stringify({
        ...rest,
        uuid,
        parentUuid,
        sessionId: input.copySessionId,
        forkedFrom: { sessionId: input.sourceSessionId, messageUuid: sourceUuid },
        ...(toolAssistant === undefined ? {} : { sourceToolAssistantUUID: toolAssistant }),
      }),
    );
    parentUuid = uuid;
  }
  // Claude resumes at the newest last-prompt's leaf when the copy has one.
  if (copyEntries.some((entry) => field(entry, "type") === "last-prompt") && tail.length > 0) {
    lines.push(
      JSON.stringify({ type: "last-prompt", leafUuid: parentUuid, sessionId: input.copySessionId }),
    );
  }
  return lines;
}

/**
 * The entry in this transcript that is `cursor`, or that a fork copied from it. Undefined when
 * neither is here; `sources` lists the sessions this one copied entries from.
 */
export function claudeCursorInTranscript(
  transcript: string,
  cursor: string,
): { readonly uuid: string | undefined; readonly sources: ReadonlyArray<string> } {
  const entries = parseTranscript(transcript) ?? [];
  const sources = new Set<string>();
  let copied: string | undefined;
  for (const entry of entries) {
    const uuid = uuidOf(entry);
    if (uuid === cursor) return { uuid, sources: [] };
    const forkedFrom = field(entry, "forkedFrom");
    const sourceSession = field(forkedFrom, "sessionId");
    if (typeof sourceSession === "string") sources.add(sourceSession);
    if (uuid !== undefined && field(forkedFrom, "messageUuid") === cursor) copied ??= uuid;
  }
  return { uuid: copied, sources: [...sources] };
}

/** The entry copied from `sourceUuid` of `sourceSessionId`, when this transcript holds one. */
export function claudeCopyOf(
  transcript: string,
  sourceSessionId: string,
  sourceUuid: string,
): string | undefined {
  for (const entry of parseTranscript(transcript) ?? []) {
    const forkedFrom = field(entry, "forkedFrom");
    if (
      field(forkedFrom, "sessionId") === sourceSessionId &&
      field(forkedFrom, "messageUuid") === sourceUuid
    ) {
      return uuidOf(entry);
    }
  }
  return undefined;
}
