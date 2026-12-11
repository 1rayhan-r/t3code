import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2Run,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  invalidatesBackgroundCompaction,
  providerThreadUsageByRun,
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionSource,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";

const now = DateTime.makeUnsafe(Date.parse("2026-12-10T12:00:00.000Z"));
const threadId = ThreadId.make("thread-bg");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread-bg");
const modelSelection = { instanceId, model: "claude-haiku-4-5" };
const nodeId = NodeId.make("node-bg");

const source: BackgroundCompactionSource = {
  appThreadId: threadId,
  providerThreadId,
  providerSessionId: ProviderSessionId.make("provider-session-bg"),
  providerInstanceId: instanceId,
  sourceNativeThreadId: "native-source",
  modelSelection,
  headUnsetAtCut: true,
  usedTokensAtCut: 45_000,
};
const compaction: PreparedBackgroundCompaction = {
  ...source,
  prepared: {
    nativeThreadId: "native-copy",
    sourceNativeThreadId: "native-source",
    cutPoint: "cut-uuid",
    modelSelection,
    afterTokenCount: 8_000,
  },
};

const providerThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: instanceId,
  providerSessionId: source.providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("claudeAgent"),
    nativeId: "native-source",
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 2,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  createdAt: now,
  updatedAt: now,
};

const run = (ordinal: number, overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make(`run-${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make(`message-${ordinal}`),
  rootNodeId: nodeId,
  activeAttemptId: RunAttemptId.make(`attempt-${ordinal}`),
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const usage = (usedTokens: number, minute: number): OrchestrationV2ProviderTurnTokenUsage => ({
  usedTokens,
  maxTokens: 200_000,
  autoCompactThreshold: 67_000,
  updatedAt: `2026-12-10T12:${String(minute).padStart(2, "0")}:00.000Z`,
});

const event = (
  type: OrchestrationV2DomainEvent["type"],
  payload: unknown,
  eventThreadId = threadId,
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`event-${type}`),
    type,
    threadId: eventThreadId,
    occurredAt: now,
    payload,
  }) as OrchestrationV2DomainEvent;

describe("shouldPrepareBackgroundCompaction", () => {
  it("starts at 65% of the harness's compaction point and never without one", () => {
    expect(shouldPrepareBackgroundCompaction(usage(43_549, 0))).toBe(false);
    expect(shouldPrepareBackgroundCompaction(usage(43_550, 0))).toBe(true);
    const { autoCompactThreshold: _threshold, ...unknownPoint } = usage(190_000, 0);
    expect(shouldPrepareBackgroundCompaction(unknownPoint)).toBe(false);
    expect(shouldPrepareBackgroundCompaction(undefined)).toBe(false);
    // With no window configured, the point the live session reports.
    expect(shouldPrepareBackgroundCompaction(unknownPoint, 367_000)).toBe(false);
    expect(shouldPrepareBackgroundCompaction(unknownPoint, 167_000)).toBe(true);
  });
});

describe("invalidatesBackgroundCompaction", () => {
  it("drops the compaction once the session moves on", () => {
    const otherNative = {
      ...providerThread,
      nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-recovered" },
    };
    const rewound = {
      ...providerThread,
      nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "earlier-head" },
    };
    const compactionItem = {
      id: TurnItemId.make("item-compaction"),
      threadId,
      runId: RunId.make("run-2"),
      nodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "Compacting context",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "compaction",
      driver: ProviderDriverKind.make("claudeAgent"),
    };
    const otherModel = { ...modelSelection, model: "claude-sonnet-4-6" };
    const moved = [
      // Rollback, lost-session recovery, or a fresh session after a failed fork.
      event("provider-thread.updated", otherNative),
      // Rollback to an earlier turn pins the head.
      event("provider-thread.updated", rewound),
      // A /compact Claude ran itself, or one a user sent while the copy was prepared.
      event("turn-item.updated", compactionItem),
      event("run.created", run(3, { modelSelection: otherModel })),
      event(
        "run.created",
        run(3, { providerThreadId: ProviderThreadId.make("provider-thread-codex") }),
      ),
      event("thread.model-selection-updated", { modelSelection: otherModel }),
      event("thread.provider-switched", {}),
      event("thread.archived", {}),
      event("thread.deleted", {}),
    ];
    for (const movedOn of moved) {
      expect(invalidatesBackgroundCompaction(source, movedOn), movedOn.type).toBe(true);
    }
    const unchanged = [
      event("provider-thread.updated", { ...providerThread, status: "active" }),
      // A queued message on the same session and selection only adds to the tail.
      event("run.created", run(3)),
      event("thread.model-selection-updated", { modelSelection }),
      event("turn-item.updated", {
        ...compactionItem,
        providerThreadId: ProviderThreadId.make("other"),
      }),
      event("thread.archived", {}, ThreadId.make("other-thread")),
    ];
    for (const kept of unchanged) {
      expect(invalidatesBackgroundCompaction(source, kept), kept.type).toBe(false);
    }
  });
});

describe("backgroundCompactionMatches", () => {
  it("needs the same native session, no pinned head, and the same selection", () => {
    const current = { providerThread, run: run(3) };
    expect(backgroundCompactionMatches(source, current)).toBe(true);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        run: run(3, { modelSelection: { ...modelSelection, model: "claude-sonnet-4-6" } }),
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "head" },
        },
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-copy" },
        },
      }),
    ).toBe(false);
  });
});

describe("backgroundCompactionApplyReason", () => {
  it("applies to a compaction run, and to another run only when the next growth reaches the point", () => {
    // 50,000 after the last run, which grew by 10,000: 60,000 stays under 67,000.
    const growing = [usage(40_000, 1), usage(50_000, 2)];
    expect(
      backgroundCompactionApplyReason({ compaction, compactionCommand: true, usageByRun: growing }),
    ).toBe("compaction_command");
    expect(
      backgroundCompactionApplyReason({
        compaction,
        compactionCommand: false,
        usageByRun: growing,
      }),
    ).toBeNull();
    // 60,000 after a run that grew by 10,000 reaches it.
    const due = [usage(50_000, 1), usage(60_000, 2)];
    expect(
      backgroundCompactionApplyReason({ compaction, compactionCommand: false, usageByRun: due }),
    ).toBe("compaction_due");
    // The same numbers with the point known only from the session.
    const withoutPoint = due.map(({ autoCompactThreshold: _point, ...rest }) => rest);
    expect(
      backgroundCompactionApplyReason({
        compaction,
        compactionCommand: false,
        usageByRun: withoutPoint,
      }),
    ).toBeNull();
    expect(
      backgroundCompactionApplyReason({
        compaction,
        compactionCommand: false,
        usageByRun: withoutPoint,
        sessionThreshold: 67_000,
      }),
    ).toBe("compaction_due");
    // One run gives no growth to judge by.
    expect(
      backgroundCompactionApplyReason({
        compaction,
        compactionCommand: false,
        usageByRun: [usage(66_000, 2)],
      }),
    ).toBeNull();
  });

  it("falls back when the copy plus the work since its cut would already reach the point", () => {
    // 8,000 after compaction plus 60,000 - 45,000 of tail is 23,000: fine.
    expect(
      backgroundCompactionApplyReason({
        compaction,
        compactionCommand: true,
        usageByRun: [usage(60_000, 2)],
      }),
    ).toBe("compaction_command");
    const bloated = {
      ...compaction,
      prepared: { ...compaction.prepared, afterTokenCount: 55_000 },
    };
    expect(
      backgroundCompactionApplyReason({
        compaction: bloated,
        compactionCommand: true,
        usageByRun: [usage(60_000, 2)],
      }),
    ).toBeNull();
  });
});

describe("providerThreadUsageByRun", () => {
  it("takes each earlier run's last usage on the provider thread", () => {
    const turn = (
      id: string,
      attempt: string,
      tokenUsage: OrchestrationV2ProviderTurnTokenUsage,
      onThread = providerThreadId,
    ) => ({
      id: ProviderTurnId.make(id),
      providerThreadId: onThread,
      nodeId,
      runAttemptId: RunAttemptId.make(attempt),
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
      tokenUsage,
    });
    const runs = [run(1), run(2), run(3, { status: "starting" })];
    const attempts = runs.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    expect(
      providerThreadUsageByRun(
        {
          runs,
          attempts,
          providerTurns: [
            turn("t1", "attempt-1", usage(30_000, 1)),
            turn("t2a", "attempt-2", usage(40_000, 2)),
            turn("t2b", "attempt-2", usage(45_000, 3)),
            turn("other", "attempt-2", usage(1_000, 4), ProviderThreadId.make("other")),
            turn("t3", "attempt-3", usage(46_000, 5)),
          ],
        },
        providerThreadId,
        3,
      ).map((entry) => entry.usedTokens),
    ).toEqual([30_000, 45_000]);
  });
});

describe("BackgroundCompactions", () => {
  it.effect(
    "holds one compaction per provider thread, taken once and never revived once dropped",
    () =>
      Effect.gen(function* () {
        const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
        expect(yield* compactions.begin(source)).toBe(true);
        expect(yield* compactions.begin({ ...source })).toBe(false);
        expect(yield* compactions.ready(providerThreadId)).toBeUndefined();
        expect(yield* compactions.finish(source, compaction.prepared)).toBe(true);
        const ready = yield* compactions.ready(providerThreadId);
        expect(ready?.prepared).toEqual(compaction.prepared);
        expect(yield* compactions.take(ready!)).toBe(true);
        expect(yield* compactions.take(ready!)).toBe(false);

        expect(yield* compactions.begin(source)).toBe(true);
        yield* compactions.dropWhere(
          (candidate) => candidate.providerThreadId === providerThreadId,
        );
        expect(yield* compactions.finish(source, compaction.prepared)).toBe(false);
        expect(yield* compactions.has(providerThreadId)).toBe(false);
      }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );
});
