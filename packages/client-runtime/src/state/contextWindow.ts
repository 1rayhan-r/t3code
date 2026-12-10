import {
  isDeliveredProviderTurn,
  resolveIdleCompaction,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ProviderThread,
  type ServerProvider,
  type ServerSettings,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  COMPACTION_SUGGESTION_MIN_TOKENS,
  isClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { resolvePendingHandoff } from "../handoff.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

// Fallback TTL: Claude's 1h cache plus slack.
const CLAUDE_RESUME_COMPACTION_FALLBACK_MS = 70 * 60_000;

// A typed `/compact`, with or without instructions, is already the compaction. Queueing a
// bare one ahead of it would run an uninstructed compaction first and charge for two.
export const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type NullableContextWindowUsage = {
  readonly [Key in keyof ThreadTokenUsageSnapshot]: undefined extends ThreadTokenUsageSnapshot[Key]
    ? Exclude<ThreadTokenUsageSnapshot[Key], undefined> | null
    : ThreadTokenUsageSnapshot[Key];
};

const CONTEXT_WINDOW_WARNING_PERCENT = 80;
const CONTEXT_WINDOW_DANGER_PERCENT = 90;

export type ContextWindowSeverity = "normal" | "warning" | "danger";

export type ContextWindowSnapshotSource = "turn-usage" | "compaction";

export type ContextWindowSnapshot = NullableContextWindowUsage & {
  readonly source: ContextWindowSnapshotSource;
  readonly remainingTokens: number | null;
  readonly usedPercentage: number | null;
  readonly remainingPercentage: number | null;
  readonly updatedAt: string;
};

/** Provider turns outside rewound runs, whose usage describes context the conversation dropped. */
function keptProviderTurns(
  projection: Pick<ThreadStructure, "providerTurns" | "runs" | "attempts">,
): ThreadStructure["providerTurns"] {
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  if (rolledBackRuns.size === 0) return projection.providerTurns;
  const discardedAttempts = new Set(
    projection.attempts
      .filter((attempt) => rolledBackRuns.has(attempt.runId))
      .map((attempt) => attempt.id),
  );
  return projection.providerTurns.filter(
    (turn) => turn.runAttemptId === null || !discardedAttempts.has(turn.runAttemptId),
  );
}

export interface ContextWindowTurnTotals {
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
}

export interface ContextWindowBreakdown {
  readonly source: ContextWindowSnapshotSource;
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly usedPercentage: number | null;
  readonly remainingTokens: number | null;
  readonly remainingPercentage: number | null;
  readonly severity: ContextWindowSeverity;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly autoCompactThreshold: number | null;
  /** Cumulative counters from the same turn that produced this snapshot; never divide by maxTokens. */
  readonly latestTurnTotals: ContextWindowTurnTotals | null;
  readonly hasDetails: boolean;
}

export interface ThreadContextWindowState {
  readonly liveUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly snapshot: ContextWindowSnapshot | null;
  readonly breakdown: ContextWindowBreakdown | null;
}

export function resolveContextWindowSeverity(usedPercentage: number | null): ContextWindowSeverity {
  if (usedPercentage === null) return "normal";
  const rounded = Math.round(Math.max(0, Math.min(100, usedPercentage)));
  if (rounded >= CONTEXT_WINDOW_DANGER_PERCENT) return "danger";
  if (rounded >= CONTEXT_WINDOW_WARNING_PERCENT) return "warning";
  return "normal";
}

export function contextWindowSharePercent(tokens: number, maxTokens: number | null): number | null {
  if (maxTokens === null || maxTokens <= 0) return null;
  return Math.round(Math.max(0, Math.min(100, (tokens / maxTokens) * 100)));
}

/** Formats cache read/write token counts that are subsets of `inputTokens` as one sub-detail line. */
export function formatContextWindowInputCacheDetail(
  input: {
    readonly cachedInputTokens: number | null;
    readonly cacheWriteTokens?: number | null;
    readonly locale: string | undefined;
  },
  resolve: M = mFallback,
): string | null {
  const cached =
    input.cachedInputTokens !== null && input.cachedInputTokens > 0
      ? input.cachedInputTokens.toLocaleString(input.locale)
      : null;
  const written =
    input.cacheWriteTokens != null && input.cacheWriteTokens > 0
      ? input.cacheWriteTokens.toLocaleString(input.locale)
      : null;
  if (cached !== null && written !== null) {
    return resolve(msg`incl. ${{ cached }} cached, ${{ written }} cache write`);
  }
  if (cached !== null) {
    return resolve(msg`incl. ${{ tokens: cached }} cached`);
  }
  if (written !== null) {
    return resolve(msg`incl. ${{ tokens: written }} cache write`);
  }
  return null;
}

/**
 * Derives a unit-consistent context-window breakdown from the latest snapshot.
 * Context-window rows come strictly from the single-request snapshot; cumulative counters
 * from the exact same turn are exposed separately in `latestTurnTotals`.
 */
export function deriveContextWindowBreakdown(
  snapshot: ContextWindowSnapshot,
  turns: ReadonlyArray<
    Pick<
      OrchestrationV2ProviderTurn,
      "providerThreadId" | "tokenUsage" | "turnTokenUsage" | "promptDropped"
    >
  >,
  providerThread?: Pick<OrchestrationV2ProviderThread, "id"> | null,
): ContextWindowBreakdown {
  const maxTokens =
    snapshot.maxTokens != null && snapshot.maxTokens > 0 ? snapshot.maxTokens : null;
  const usedPercentage =
    maxTokens !== null && snapshot.usedPercentage !== null
      ? Math.max(0, Math.min(100, snapshot.usedPercentage))
      : null;
  const remainingTokens =
    maxTokens !== null
      ? (snapshot.remainingTokens ?? Math.max(0, Math.round(maxTokens - snapshot.usedTokens)))
      : null;
  const remainingPercentage = usedPercentage !== null ? Math.max(0, 100 - usedPercentage) : null;

  let latestTurnTotals: ContextWindowTurnTotals | null = null;
  if (snapshot.source === "turn-usage") {
    let matchingTurn: (typeof turns)[number] | null = null;
    for (const turn of turns) {
      if (!isDeliveredProviderTurn(turn)) continue;
      if (providerThread != null && turn.providerThreadId !== providerThread.id) continue;
      if (turn.tokenUsage === undefined) continue;
      if (
        matchingTurn === null ||
        Date.parse(turn.tokenUsage.updatedAt) >= Date.parse(matchingTurn.tokenUsage!.updatedAt)
      ) {
        matchingTurn = turn;
      }
    }

    const turnUsage =
      matchingTurn !== null &&
      matchingTurn.tokenUsage?.updatedAt === snapshot.updatedAt &&
      matchingTurn.tokenUsage.usedTokens === snapshot.usedTokens &&
      matchingTurn.turnTokenUsage !== undefined &&
      matchingTurn.turnTokenUsage.usageStatus !== "unavailable" &&
      matchingTurn.turnTokenUsage.localCommand !== true
        ? matchingTurn.turnTokenUsage
        : undefined;

    if (turnUsage !== undefined) {
      const totals: ContextWindowTurnTotals = {
        inputTokens: asFiniteNumber(turnUsage.inputTokens),
        cachedInputTokens: asFiniteNumber(turnUsage.cachedInputTokens),
        cacheWriteTokens: asFiniteNumber(turnUsage.cacheCreationTokens),
        outputTokens: asFiniteNumber(turnUsage.outputTokens),
        reasoningTokens: asFiniteNumber(turnUsage.reasoningTokens),
      };
      if (
        totals.inputTokens !== null ||
        totals.cachedInputTokens !== null ||
        totals.cacheWriteTokens !== null ||
        totals.outputTokens !== null
      ) {
        latestTurnTotals = totals;
      }
    }
  }

  const inputTokens = snapshot.inputTokens ?? null;
  const cachedInputTokens = snapshot.cachedInputTokens ?? null;
  const outputTokens = snapshot.outputTokens ?? null;
  const reasoningOutputTokens = snapshot.reasoningOutputTokens ?? null;
  const hasDetails =
    inputTokens !== null ||
    cachedInputTokens !== null ||
    outputTokens !== null ||
    latestTurnTotals !== null;

  return {
    source: snapshot.source,
    usedTokens: snapshot.usedTokens,
    maxTokens,
    usedPercentage,
    remainingTokens,
    remainingPercentage,
    severity: resolveContextWindowSeverity(usedPercentage),
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    autoCompactThreshold: snapshot.autoCompactThreshold ?? null,
    latestTurnTotals,
    hasDetails,
  };
}

export function deriveThreadContextWindowState(
  projection:
    | Pick<
        ThreadStructure,
        | "thread"
        | "contextTransfers"
        | "providerThreads"
        | "providerTurns"
        | "runs"
        | "attempts"
        | "visibleTurnItems"
      >
    | null
    | undefined,
  visibleTurnItems?: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>,
): ThreadContextWindowState {
  if (projection == null) {
    return { liveUsage: null, snapshot: null, breakdown: null };
  }
  const activeProviderThread =
    projection.providerThreads.find(
      (thread) => thread.id === projection.thread.activeProviderThreadId,
    ) ?? null;
  const providerTurns = keptProviderTurns(projection);
  const liveUsage = latestProviderTurnTokenUsage(providerTurns, projection, activeProviderThread);
  const snapshot = deriveLatestContextWindowSnapshot(
    visibleTurnItems ?? projection.visibleTurnItems,
    liveUsage,
    activeProviderThread,
  );
  const breakdown =
    snapshot === null
      ? null
      : deriveContextWindowBreakdown(snapshot, providerTurns, activeProviderThread);
  return { liveUsage, snapshot, breakdown };
}

export function deriveThreadContextWindowBreakdown(
  projection:
    | Pick<
        ThreadStructure,
        | "thread"
        | "contextTransfers"
        | "providerThreads"
        | "providerTurns"
        | "runs"
        | "attempts"
        | "visibleTurnItems"
      >
    | null
    | undefined,
  visibleTurnItems?: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>,
): ContextWindowBreakdown | null {
  return deriveThreadContextWindowState(projection, visibleTurnItems).breakdown;
}

/**
 * Newest report by timestamp among the active provider thread's turns, since a provider switch leaves
 * the previous provider's report behind. Without an active provider thread, every turn is a candidate.
 */
export function latestProviderTurnTokenUsage(
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "tokenUsage">>,
  projection?: Pick<ThreadStructure, "thread" | "contextTransfers"> | null,
  providerThread?: Pick<OrchestrationV2ProviderThread, "id" | "contextUsage"> | null,
): OrchestrationV2ProviderTurnTokenUsage | null {
  let latest: OrchestrationV2ProviderTurnTokenUsage | null = null;
  for (const { providerThreadId, tokenUsage } of turns) {
    if (tokenUsage === undefined) continue;
    if (providerThread != null && providerThreadId !== providerThread.id) continue;
    // Ties go to the later entry, since live upserts append.
    if (latest === null || Date.parse(tokenUsage.updatedAt) >= Date.parse(latest.updatedAt)) {
      latest = tokenUsage;
    }
  }
  if (latest !== null || projection == null || providerThread?.contextUsage != null) return latest;
  const forkedFrom = projection.thread.forkedFrom;
  if (forkedFrom?.type !== "run") return null;
  return (
    projection.contextTransfers.find(
      (transfer) =>
        transfer.type === "fork" &&
        transfer.targetThreadId === projection.thread.id &&
        transfer.sourceThreadId === forkedFrom.threadId &&
        transfer.sourcePoint.runId === forkedFrom.runId &&
        transfer.sourceProviderInstanceId === projection.thread.modelSelection.instanceId &&
        (transfer.status === "pending" || transfer.resolution?.strategy === "native_fork"),
    )?.sourceTokenUsage ?? null
  );
}

type CompactionItem = Extract<ThreadStructureTurnItem, { readonly type: "compaction" }>;

// A retired provider thread's items say nothing about the active conversation.
function isRetiredProviderThreadItem(
  item: CompactionItem,
  providerThread: Pick<OrchestrationV2ProviderThread, "id"> | null | undefined,
): boolean {
  return (
    providerThread != null &&
    item.providerThreadId != null &&
    item.providerThreadId !== providerThread.id
  );
}

function compactionSnapshot(
  item: CompactionItem,
  maxTokens: number | null,
  updatedAt: string,
): ContextWindowSnapshot | null {
  const usedTokens = asFiniteNumber(item.afterTokenCount);
  if (usedTokens === null || usedTokens < 0) return null;
  const usedPercentage =
    maxTokens !== null && maxTokens > 0 ? Math.min(100, (usedTokens / maxTokens) * 100) : null;
  return {
    source: "compaction",
    usedTokens,
    totalProcessedTokens: asFiniteNumber(item.beforeTokenCount),
    maxTokens,
    remainingTokens: maxTokens !== null ? Math.max(0, Math.round(maxTokens - usedTokens)) : null,
    usedPercentage,
    remainingPercentage: usedPercentage !== null ? Math.max(0, 100 - usedPercentage) : null,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
    lastUsedTokens: null,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastOutputTokens: null,
    lastReasoningOutputTokens: null,
    toolUses: null,
    durationMs: null,
    compactsAutomatically: true,
    autoCompactThreshold: null,
    cost: null,
    updatedAt,
  };
}

export function deriveLatestContextWindowSnapshot(
  entries: ReadonlyArray<{
    readonly item: ThreadStructureTurnItem;
  }>,
  liveUsage?: OrchestrationV2ProviderTurnTokenUsage | null,
  providerThread?: Pick<OrchestrationV2ProviderThread, "id" | "contextUsage" | "updatedAt"> | null,
): ContextWindowSnapshot | null {
  const latestCompletedCompaction = entries.findLast(
    (entry): entry is { readonly item: CompactionItem } =>
      entry.item.type === "compaction" &&
      entry.item.status === "completed" &&
      !isRetiredProviderThreadItem(entry.item, providerThread),
  )?.item;
  const usageUpdatedAt =
    liveUsage?.updatedAt ??
    (providerThread?.contextUsage != null ? DateTime.formatIso(providerThread.updatedAt) : null);
  if (latestCompletedCompaction !== undefined) {
    const compactedAt = DateTime.formatIso(
      latestCompletedCompaction.completedAt ?? latestCompletedCompaction.updatedAt,
    );
    // Usage reported before the compaction describes the context it just discarded; usage at
    // the same instant is the provider's own post-compaction report.
    if (usageUpdatedAt === null || Date.parse(compactedAt) > Date.parse(usageUpdatedAt)) {
      return compactionSnapshot(
        latestCompletedCompaction,
        liveUsage?.maxTokens ?? asFiniteNumber(providerThread?.contextUsage?.maxTokens),
        compactedAt,
      );
    }
  }

  if (liveUsage != null) {
    const usedTokens = Math.max(0, liveUsage.usedTokens);
    const maxTokens = liveUsage.maxTokens ?? null;
    const usedPercentage =
      maxTokens !== null && maxTokens > 0 ? Math.min(100, (usedTokens / maxTokens) * 100) : null;
    const remainingTokens =
      maxTokens !== null ? Math.max(0, Math.round(maxTokens - usedTokens)) : null;
    const remainingPercentage = usedPercentage !== null ? Math.max(0, 100 - usedPercentage) : null;
    return {
      source: "turn-usage",
      usedTokens,
      totalProcessedTokens: null,
      maxTokens,
      remainingTokens,
      usedPercentage,
      remainingPercentage,
      inputTokens: liveUsage.inputTokens ?? null,
      cachedInputTokens: liveUsage.cachedInputTokens ?? null,
      outputTokens: liveUsage.outputTokens ?? null,
      reasoningOutputTokens: liveUsage.reasoningOutputTokens ?? null,
      lastUsedTokens: null,
      lastInputTokens: null,
      lastCachedInputTokens: null,
      lastOutputTokens: null,
      lastReasoningOutputTokens: null,
      toolUses: null,
      durationMs: null,
      compactsAutomatically: true,
      autoCompactThreshold: liveUsage.autoCompactThreshold ?? null,
      cost: null,
      updatedAt: liveUsage.updatedAt,
    };
  }
  const providerUsage = providerThread?.contextUsage;
  const providerUsageUpdatedAt = providerThread?.updatedAt;
  if (
    providerUsage !== null &&
    providerUsage !== undefined &&
    providerUsageUpdatedAt !== undefined
  ) {
    const maxTokens = asFiniteNumber(providerUsage.maxTokens);
    const usedTokens = providerUsage.usedTokens;
    const usedPercentage =
      maxTokens !== null && maxTokens > 0 ? Math.min(100, (usedTokens / maxTokens) * 100) : null;
    return {
      source: "turn-usage",
      usedTokens,
      totalProcessedTokens: asFiniteNumber(providerUsage.totalProcessedTokens),
      maxTokens,
      remainingTokens: maxTokens === null ? null : Math.max(0, Math.round(maxTokens - usedTokens)),
      usedPercentage,
      remainingPercentage: usedPercentage === null ? null : Math.max(0, 100 - usedPercentage),
      inputTokens: asFiniteNumber(providerUsage.inputTokens),
      cachedInputTokens: asFiniteNumber(providerUsage.cachedInputTokens),
      outputTokens: asFiniteNumber(providerUsage.outputTokens),
      reasoningOutputTokens: asFiniteNumber(providerUsage.reasoningOutputTokens),
      lastUsedTokens: asFiniteNumber(providerUsage.lastUsedTokens),
      lastInputTokens: asFiniteNumber(providerUsage.lastInputTokens),
      lastCachedInputTokens: asFiniteNumber(providerUsage.lastCachedInputTokens),
      lastOutputTokens: asFiniteNumber(providerUsage.lastOutputTokens),
      lastReasoningOutputTokens: asFiniteNumber(providerUsage.lastReasoningOutputTokens),
      toolUses: asFiniteNumber(providerUsage.toolUses),
      durationMs: asFiniteNumber(providerUsage.durationMs),
      compactsAutomatically: providerUsage.compactsAutomatically ?? null,
      cost: providerUsage.cost ?? null,
      autoCompactThreshold: providerUsage.autoCompactThreshold ?? null,
      updatedAt: DateTime.formatIso(providerUsageUpdatedAt),
    };
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]?.item;
    if (item?.type !== "compaction" || isRetiredProviderThreadItem(item, providerThread)) {
      continue;
    }
    const snapshot = compactionSnapshot(
      item,
      null,
      DateTime.formatIso(item.startedAt ?? item.updatedAt),
    );
    if (snapshot !== null) return snapshot;
  }

  return null;
}

export function hasDismissedResumeCompaction(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): boolean {
  return activities.some((activity) => {
    if (activity.kind !== "user-input.resolved") return false;
    const payload = activity.payload;
    if (!payload || typeof payload !== "object") return false;
    const answers = (payload as { readonly answers?: unknown }).answers;
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false;

    return Object.entries(answers).some(
      ([question, answer]) =>
        isClaudeResumeCompactionQuestion(question) &&
        answer === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
    );
  });
}

export function shouldOfferResumeCompaction(input: {
  readonly provider: string | null | undefined;
  readonly usedTokens: number | null | undefined;
  readonly updatedAt: string | null | undefined;
  readonly promptCacheTtlMs?: number | undefined;
  readonly now: string;
}): boolean {
  if (
    input.provider !== "claudeAgent" ||
    (input.usedTokens ?? 0) < COMPACTION_SUGGESTION_MIN_TOKENS
  ) {
    return false;
  }

  const updatedAt = Date.parse(input.updatedAt ?? "");
  const now = Date.parse(input.now);
  return (
    Number.isFinite(updatedAt) &&
    Number.isFinite(now) &&
    now - updatedAt >= (input.promptCacheTtlMs ?? CLAUDE_RESUME_COMPACTION_FALLBACK_MS)
  );
}

/**
 * The tokens a plain send into an idle thread compacts first, as web's composer does under
 * "When you return", or null when it sends as is. Web reads the same state for its "Compact and
 * send" button. A send that hands off to another conversation starts that one fresh, so only the
 * resumed one counts.
 */
export function compactBeforeSendTokens(input: {
  readonly projection: Pick<
    ThreadStructure,
    | "thread"
    | "contextTransfers"
    | "providerThreads"
    | "providerTurns"
    | "runtimeRequests"
    | "runs"
    | "attempts"
    | "visibleTurnItems"
  >;
  readonly visibleTurnItems: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>;
  readonly selection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "compactIdleThreads" | "idleCompaction"
  >;
  readonly text: string;
  readonly threadIdle: boolean;
  readonly now: string;
}): number | null {
  const { projection } = input;
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  if (
    provider === undefined ||
    !input.threadIdle ||
    COMPACT_COMMAND_PATTERN.test(input.text) ||
    resolveIdleCompaction(input.settings, provider.instanceId) === "off" ||
    !provider.slashCommands.some((command) => command.name === "compact") ||
    resolvePendingHandoff(projection, input.selection, input.providers) !== null ||
    projection.runtimeRequests.some((request) => request.status === "pending") ||
    projection.runs.some((run) => run.status === "queued" && run.queueHeld === true) ||
    (!input.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        (item.text.trim().toLowerCase() !== "/compact" || item.attachments.length > 0),
    ) &&
      !projection.runs.some(
        (run) =>
          run.status !== "rolled_back" &&
          run.startedAt !== null &&
          !input.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.runId === run.id,
          ),
      )) ||
    hasDismissedResumeCompaction(
      projection.runtimeRequests
        .filter((request) => request.kind === "user_input" && request.status === "resolved")
        .map((request) => ({ kind: "user-input.resolved", payload: { answers: request.answers } })),
    )
  ) {
    return null;
  }
  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === activeProviderThreadId,
  );
  const liveUsage = latestProviderTurnTokenUsage(
    keptProviderTurns(projection).filter(
      (turn) => turn.providerThreadId === activeProviderThreadId,
    ),
    input.selection.instanceId === projection.thread.modelSelection.instanceId ? projection : null,
    providerThread,
  );
  const contextWindow = deriveLatestContextWindowSnapshot(
    input.visibleTurnItems,
    liveUsage,
    providerThread,
  );
  return contextWindow !== null &&
    shouldOfferResumeCompaction({
      provider: provider.driver,
      usedTokens: contextWindow.usedTokens,
      updatedAt: contextWindow.updatedAt,
      promptCacheTtlMs: liveUsage?.promptCacheTtlMs,
      now: input.now,
    })
    ? contextWindow.usedTokens
    : null;
}
