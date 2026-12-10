import {
  type ChatAttachment,
  isCompactionCommandMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { compactionBlocksSteering } from "./composerDispatch.ts";
import type { ThreadStructure } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

type Projection = ThreadStructure;
type Run = Projection["runs"][number];
type Message = Projection["messages"][number];
type ProviderSession = Projection["providerSessions"][number];

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running", "waiting"]);
const MERGE_BACK_RUN_STATUSES = new Set<Run["status"]>(["waiting", "completed"]);
const MERGE_BACK_BLOCKING_RUN_STATUSES = new Set<Run["status"]>([
  "preparing",
  "starting",
  "running",
]);

export interface QueuedThreadRun {
  readonly run: Run;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly messageId: Message["id"];
  readonly context?: Message["context"];
  /** After Stop the server still moves a queued command first, but rejects a steer. */
  readonly stopBlocksPromotion: boolean;
  /** A fresh session or a requested result needs its own turn: it may skip compaction, not steer. */
  readonly startsOwnTurn: boolean;
  /** Carries the attribution a sent message shows: automation, agent sender, or guest. */
  readonly message?: Message;
}

export interface ThreadQueueWorkflowState {
  readonly activeRun: Run | null;
  readonly queuedRuns: ReadonlyArray<QueuedThreadRun>;
  readonly isHeld: boolean;
  readonly canPromoteToSteer: boolean;
  /** The active run is a compaction, so promoting a queued message stops it instead of steering. */
  readonly promoteSkipsCompaction: boolean;
  readonly canSendNow: boolean;
}

export function resolveActiveThreadRun(projection: Pick<Projection, "runs">): Run | null {
  return projection.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
}

/**
 * A successfully finished provider turn remains in `waiting` while its
 * checkpoint is captured. Keep that newest turn available for merge-back
 * instead of falling through to an older fully checkpointed run.
 */
export function resolveLatestMergeBackRun(projection: Projection): Run | null {
  const latestProviderFinishedRun = projection.runs.reduce<Run | null>(
    (latest, run) =>
      MERGE_BACK_RUN_STATUSES.has(run.status) && (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  if (latestProviderFinishedRun === null) return null;

  const hasNewerActiveRun = projection.runs.some(
    (run) =>
      run.ordinal > latestProviderFinishedRun.ordinal &&
      MERGE_BACK_BLOCKING_RUN_STATUSES.has(run.status),
  );
  return hasNewerActiveRun ? null : latestProviderFinishedRun;
}

function resolveThreadProviderSession(projection: Projection): ProviderSession | null {
  const activeRun = resolveActiveThreadRun(projection);
  const providerThreadId = activeRun?.providerThreadId ?? projection.thread.activeProviderThreadId;
  const activeProviderThread =
    providerThreadId === null
      ? null
      : (projection.providerThreads.find((thread) => thread.id === providerThreadId) ?? null);
  const attachedProviderThread =
    activeProviderThread ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.providerSessionId !== null,
    ) ??
    null;
  const sessionId = attachedProviderThread?.providerSessionId ?? null;
  if (sessionId !== null) {
    return projection.providerSessions.find((session) => session.id === sessionId) ?? null;
  }
  return (
    projection.providerSessions.findLast(
      (session) => session.status !== "stopped" && session.status !== "error",
    ) ?? null
  );
}

export function threadSteersDuringCompaction(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  return (
    resolveThreadProviderSession(projection)?.capabilities.turns.activeSteeringDuringCompaction ===
    true
  );
}

function supportsSteering(turns: OrchestrationV2ProviderCapabilities["turns"]): boolean {
  return (
    turns.supportsActiveSteering ||
    (turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

/** The server rejects a steer into a run that Stop has reached, though the run still reads as running. */
export function runStopRequested(
  projection: Pick<Projection, "turnItems"> | null | undefined,
  runId: Run["id"] | null | undefined,
): boolean {
  if (projection == null || runId == null) return false;
  return projection.turnItems.some(
    (item) =>
      item.runId === runId && item.type === "run_interrupt_request" && item.status !== "cancelled",
  );
}

export function threadCanSteer(
  projection: Projection | null,
  input: {
    readonly compactCommandIsActive: boolean;
    readonly compactionRunning: boolean;
    readonly activeRunId: Run["id"] | null | undefined;
  },
): boolean {
  const turns = projection && resolveThreadProviderSession(projection)?.capabilities.turns;
  // A steer submitted before the session attaches can wait for its provider turn.
  if (turns && !supportsSteering(turns)) return false;
  if (runStopRequested(projection, input.activeRunId)) return false;
  return !compactionBlocksSteering({
    compactCommandIsActive: input.compactCommandIsActive,
    compactionRunning: input.compactionRunning,
    steersDuringCompaction: turns?.activeSteeringDuringCompaction === true,
    run: projection?.runs.find((run) => run.id === input.activeRunId),
    messages: projection?.messages,
  });
}

export function threadSupportsProviderHandoff(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  const session = resolveThreadProviderSession(projection);
  if (session !== null) {
    return session.capabilities.sessions.supportsProviderSwitchingViaHandoff;
  }
  if (resolveActiveThreadRun(projection) !== null) return false;
  if (projection.thread.historyOrigin === "v1_import" || projection.runs.length === 0) return true;

  // Detaching a stopped session removes it from the projection. The server still
  // hands off from saved app history, which needs the source provider thread but
  // not its native ref.
  return projection.providerThreads.some(
    (thread) =>
      thread.id === projection.thread.activeProviderThreadId &&
      thread.appThreadId === projection.thread.id &&
      thread.providerInstanceId === projection.thread.modelSelection.instanceId,
  );
}

export function getUserQueuedThreadRuns(
  projection: Pick<Projection, "runs" | "messages">,
): ReadonlyArray<Run> {
  if (!projection.runs.some((run) => run.status === "queued")) return [];

  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter(
        (message) =>
          message.delegatedCompletion !== undefined || message.notification !== undefined,
      )
      .map((message) => message.id),
  );
  return projection.runs.filter(
    (run) => run.status === "queued" && !automaticCompletionMessageIds.has(run.userMessageId),
  );
}

export function deriveThreadQueueWorkflowState(
  projection: Projection,
  resolve: M = mFallback,
): ThreadQueueWorkflowState {
  const activeRun = resolveActiveThreadRun(projection);
  const session = resolveThreadProviderSession(projection);
  const capabilities = session?.capabilities.turns;
  const canSteer = capabilities !== undefined && supportsSteering(capabilities);
  const activeMessage = projection.messages.find(
    (message) => message.id === activeRun?.userMessageId,
  );
  const promoteSkipsCompaction =
    activeMessage !== undefined && isCompactionCommandMessage(activeMessage);
  const hasSteerableProviderTurn =
    activeRun?.status === "running" &&
    activeRun.activeAttemptId !== null &&
    projection.providerTurns.some(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
    );
  const stopRequested = runStopRequested(projection, activeRun?.id) && !promoteSkipsCompaction;
  const queuedRuns = copySorted(
    getUserQueuedThreadRuns(projection),
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  ).map((run) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return {
      run,
      // A queued guest message shows the guest's words; the agent still gets the attributed text.
      text: message?.context?.guest?.text ?? message?.text ?? resolve(msg("Queued message")),
      attachments: message?.attachments ?? [],
      messageId: run.userMessageId,
      stopBlocksPromotion: stopRequested && !(message !== undefined && isSlashCommand(message)),
      startsOwnTurn: run.freshContext === true || run.outputSchema !== undefined,
      ...(message?.context ? { context: message.context } : {}),
      ...(message ? { message } : {}),
    };
  });

  return {
    activeRun,
    queuedRuns,
    isHeld: projection.runs.some((run) => run.status === "queued" && run.queueHeld === true),
    canSendNow:
      activeRun === null &&
      projection.thread.archivedAt == null &&
      projection.thread.deletedAt == null,
    canPromoteToSteer:
      promoteSkipsCompaction ||
      ((activeRun?.status === "preparing" || activeRun?.status === "starting") &&
        (capabilities === undefined || canSteer)) ||
      (hasSteerableProviderTurn && canSteer),
    promoteSkipsCompaction,
  };
}

export type QueuedRunReorderDirection = "up" | "down";

/**
 * Resolves the `beforeRunId` target for `queued-run.reorder` when moving `runId`
 * one slot earlier (`"up"`) or later (`"down"`). Returns `null` to move to the end
 * of the queue, or `undefined` when the move is out of bounds.
 */
export function resolveQueuedRunReorderTarget(
  queuedRunIds: ReadonlyArray<Run["id"]>,
  runId: Run["id"],
  direction: QueuedRunReorderDirection,
): Run["id"] | null | undefined {
  const index = queuedRunIds.indexOf(runId);
  if (index === -1) return undefined;
  if (direction === "up") {
    return index > 0 ? queuedRunIds[index - 1]! : undefined;
  }
  return index < queuedRunIds.length - 1 ? (queuedRunIds[index + 2] ?? null) : undefined;
}

type QueueMutationTarget =
  | { readonly action: "resume-queue" }
  | { readonly action: "send" | "reorder" | "remove"; readonly runId: Run["id"] };

type QueueMutationOutcome =
  | { readonly status: "succeeded" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly reason: string };

type QueueMutationRunResult =
  | { readonly status: "busy" }
  | { readonly status: "stale" }
  | QueueMutationOutcome;

type QueueMutationState =
  | { readonly phase: "idle" }
  | {
      readonly phase: "mutating";
      readonly attemptId: number;
      readonly target: QueueMutationTarget;
    }
  | {
      readonly phase: "failed";
      readonly attemptId: number;
      readonly target: QueueMutationTarget;
      readonly reason: string;
    };

type QueueMutationEvent =
  | {
      readonly type: "start";
      readonly attemptId: number;
      readonly target: QueueMutationTarget;
    }
  | { readonly type: "succeed"; readonly attemptId: number }
  | { readonly type: "cancel"; readonly attemptId: number }
  | { readonly type: "fail"; readonly attemptId: number; readonly reason: string }
  | { readonly type: "reset" };

const IDLE_QUEUE_MUTATION: QueueMutationState = { phase: "idle" };

function transitionQueueMutation(
  state: QueueMutationState,
  event: QueueMutationEvent,
): QueueMutationState {
  switch (event.type) {
    case "start":
      return state.phase === "mutating"
        ? state
        : { phase: "mutating", attemptId: event.attemptId, target: event.target };
    case "succeed":
    case "cancel":
      return state.phase === "mutating" && state.attemptId === event.attemptId
        ? IDLE_QUEUE_MUTATION
        : state;
    case "fail":
      return state.phase === "mutating" && state.attemptId === event.attemptId
        ? {
            phase: "failed",
            attemptId: state.attemptId,
            target: state.target,
            reason: event.reason,
          }
        : state;
    case "reset":
      return IDLE_QUEUE_MUTATION;
  }
}

function classifyQueueMutationResult(
  result: AtomCommandResult<unknown, unknown> | null | undefined,
  formatError: (error: unknown) => string,
): QueueMutationOutcome {
  if (result == null) return { status: "cancelled" };
  if (result._tag === "Success") return { status: "succeeded" };
  if (isAtomCommandInterrupted(result)) return { status: "cancelled" };
  return { status: "failed", reason: formatError(squashAtomCommandFailure(result)) };
}

export function isQueueMutationBusy(state: QueueMutationState): boolean {
  return state.phase === "mutating";
}

export function queueMutationFailure(state: QueueMutationState) {
  return state.phase === "failed" ? state : null;
}

/**
 * Single-flight queue mutation store per thread. Reads synchronously for shortcut
 * handlers and notifies React via `useSyncExternalStore`, tagging each attempt so
 * stale completions after reset or unmount cannot clear a newer attempt.
 */
export function createQueueMutationStore() {
  let state: QueueMutationState = IDLE_QUEUE_MUTATION;
  let nextAttemptId = 0;
  const listeners = new Set<() => void>();

  const dispatch = (event: QueueMutationEvent): boolean => {
    const next = transitionQueueMutation(state, event);
    if (next === state) return false;
    state = next;
    for (const listener of listeners) listener();
    return true;
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    reset: () => {
      dispatch({ type: "reset" });
    },
    async run(
      target: QueueMutationTarget,
      execute: () => Promise<AtomCommandResult<unknown, unknown> | null | undefined>,
      formatError: (error: unknown) => string,
    ): Promise<QueueMutationRunResult> {
      if (isQueueMutationBusy(state)) return { status: "busy" };
      const attemptId = ++nextAttemptId;
      if (!dispatch({ type: "start", attemptId, target })) return { status: "busy" };
      let outcome: QueueMutationOutcome;
      try {
        outcome = classifyQueueMutationResult(await execute(), formatError);
      } catch (error) {
        outcome = { status: "failed", reason: formatError(error) };
      }
      const applied =
        outcome.status === "succeeded"
          ? dispatch({ type: "succeed", attemptId })
          : outcome.status === "cancelled"
            ? dispatch({ type: "cancel", attemptId })
            : dispatch({ type: "fail", attemptId, reason: outcome.reason });
      return applied ? outcome : { status: "stale" };
    },
  };
}

export function canForkProjectedAssistantItem(input: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly capabilities?: OrchestrationV2ProviderCapabilities | undefined;
}): boolean {
  const item = input.projectedItem.item;
  if (item.type !== "assistant_message" || item.runId === null || item.status !== "completed") {
    return false;
  }
  if (input.capabilities === undefined) {
    // Historical and inherited rows may outlive their provider-session record.
    // Keep the portable server-side fallback available when capability evidence
    // is absent; a known incapable provider is rejected below.
    return true;
  }
  const capabilities = input.capabilities;
  const canForkNatively =
    capabilities.threads.canForkThread &&
    capabilities.threads.canForkFromTurn &&
    capabilities.identity.nativeThreadIds === "strong";
  return canForkNatively || capabilities.context.supportsFullThreadHandoff;
}

export function canDetachThreadProviderSession(projection: Projection): boolean {
  const session = resolveThreadProviderSession(projection);
  return session !== null && session.status !== "stopped" && session.status !== "error";
}
