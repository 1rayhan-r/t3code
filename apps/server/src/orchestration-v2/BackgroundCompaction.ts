import type {
  ModelSelection,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

// Codex starts its own background compaction at 65% of its compaction point
// (model_async_compact_threshold_percent), so other harnesses start there too.
const BACKGROUND_COMPACTION_START_RATIO = 0.65;

/** What a background compaction was made from, kept to tell whether the session moved on since. */
export interface BackgroundCompactionSource {
  readonly appThreadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly sourceNativeThreadId: string;
  readonly modelSelection: ModelSelection;
  /** False for a harness that records a head after every turn, where a head is not a rewind. */
  readonly headUnsetAtCut: boolean;
  /** The session's context size when the copy was cut. */
  readonly usedTokensAtCut: number;
}

export interface PreparedBackgroundCompaction extends BackgroundCompactionSource {
  readonly prepared: ProviderAdapter.ProviderAdapterV2PreparedCompaction;
}

/**
 * The session is close enough to the harness's own compaction point to prepare one beside it.
 * `sessionThreshold` is the point the session reports when its token usage does not.
 */
export function shouldPrepareBackgroundCompaction(
  usage: OrchestrationV2ProviderTurnTokenUsage | undefined,
  sessionThreshold?: number,
): boolean {
  const threshold = usage?.autoCompactThreshold ?? sessionThreshold;
  return (
    usage !== undefined &&
    threshold !== undefined &&
    usage.usedTokens >= BACKGROUND_COMPACTION_START_RATIO * threshold
  );
}

/** The domain event shows the session moved on from what the compaction was made from. */
export function invalidatesBackgroundCompaction(
  source: BackgroundCompactionSource,
  event: OrchestrationV2DomainEvent,
): boolean {
  switch (event.type) {
    case "provider-thread.updated":
      return (
        event.payload.id === source.providerThreadId &&
        (event.payload.nativeThreadRef?.nativeId !== source.sourceNativeThreadId ||
          (source.headUnsetAtCut && event.payload.nativeConversationHeadRef !== null))
      );
    case "turn-item.updated":
      return (
        event.payload.type === "compaction" &&
        event.payload.providerThreadId === source.providerThreadId
      );
    case "run.created":
      return (
        event.threadId === source.appThreadId &&
        (event.payload.providerThreadId !== source.providerThreadId ||
          !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection))
      );
    case "thread.model-selection-updated":
      return (
        event.threadId === source.appThreadId &&
        !modelSelectionsEqual(event.payload.modelSelection, source.modelSelection)
      );
    case "thread.archived":
    case "thread.deleted":
    case "thread.provider-switched":
      return event.threadId === source.appThreadId;
    default:
      return false;
  }
}

/** The run about to start may use the compaction: same native session, head and selection. */
export function backgroundCompactionMatches(
  source: BackgroundCompactionSource,
  current: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly run: Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection">;
  },
): boolean {
  return (
    current.providerThread.id === source.providerThreadId &&
    current.providerThread.nativeThreadRef?.nativeId === source.sourceNativeThreadId &&
    (!source.headUnsetAtCut || current.providerThread.nativeConversationHeadRef === null) &&
    current.run.providerInstanceId === source.providerInstanceId &&
    modelSelectionsEqual(current.run.modelSelection, source.modelSelection)
  );
}

/** The last reported usage of each earlier run on the provider thread, oldest run first. */
export function providerThreadUsageByRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  providerThreadId: ProviderThreadId,
  beforeRunOrdinal: number,
): ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage> {
  const runOrdinalByAttempt = new Map(
    projection.attempts.flatMap((attempt) => {
      const run = projection.runs.find((candidate) => candidate.id === attempt.runId);
      return run === undefined || run.ordinal >= beforeRunOrdinal
        ? []
        : [[attempt.id, run.ordinal] as const];
    }),
  );
  const latestByRun = new Map<number, OrchestrationV2ProviderTurnTokenUsage>();
  for (const turn of projection.providerTurns) {
    const ordinal =
      turn.runAttemptId === null ? undefined : runOrdinalByAttempt.get(turn.runAttemptId);
    if (turn.providerThreadId !== providerThreadId || ordinal === undefined) continue;
    const usage = turn.tokenUsage;
    const current = latestByRun.get(ordinal);
    if (
      usage !== undefined &&
      (current === undefined || Date.parse(usage.updatedAt) >= Date.parse(current.updatedAt))
    ) {
      latestByRun.set(ordinal, usage);
    }
  }
  return [...latestByRun.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, usage]) => usage);
}

/**
 * Why the starting run should switch to the prepared compaction, or null to leave it for later.
 * A compaction the run asks for always takes it. Any other run takes it only when the previous
 * run's growth would carry it past the harness's compaction point. Either way it must leave the
 * session below that point once the work since the cut is added back.
 */
export function backgroundCompactionApplyReason(input: {
  readonly compaction: PreparedBackgroundCompaction;
  readonly compactionCommand: boolean;
  readonly usageByRun: ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage>;
  readonly sessionThreshold?: number | undefined;
}): "compaction_command" | "compaction_due" | null {
  const latest = input.usageByRun.at(-1);
  const threshold = latest?.autoCompactThreshold ?? input.sessionThreshold;
  const afterTokenCount = input.compaction.prepared.afterTokenCount;
  if (latest !== undefined && threshold !== undefined && afterTokenCount !== undefined) {
    const tailTokens = Math.max(0, latest.usedTokens - input.compaction.usedTokensAtCut);
    if (afterTokenCount + tailTokens >= threshold) return null;
  }
  if (input.compactionCommand) return "compaction_command";
  const previous = input.usageByRun.at(-2);
  if (latest === undefined || previous === undefined || threshold === undefined) return null;
  const growth = Math.max(0, latest.usedTokens - previous.usedTokens);
  return latest.usedTokens + growth >= threshold ? "compaction_due" : null;
}
