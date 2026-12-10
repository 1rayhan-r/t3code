import type {
  OrchestrationV2DomainEvent,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import {
  invalidatesBackgroundCompaction,
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionSource,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

type Entry =
  | { readonly state: "preparing"; readonly source: BackgroundCompactionSource }
  | ({ readonly state: "ready" } & PreparedBackgroundCompaction);

/**
 * At most one background compaction per provider thread, in memory: a restart loses them and the
 * thread compacts as it did before. Turn start takes a ready one; the watcher fills and drops them.
 */
export class BackgroundCompactions extends Context.Service<
  BackgroundCompactions,
  {
    readonly ready: (
      providerThreadId: ProviderThreadId,
    ) => Effect.Effect<PreparedBackgroundCompaction | undefined>;
    /** False when another caller took it or the watcher dropped it first. */
    readonly take: (compaction: PreparedBackgroundCompaction) => Effect.Effect<boolean>;
    readonly begin: (source: BackgroundCompactionSource) => Effect.Effect<boolean>;
    /** False when the entry was dropped while it was being prepared. */
    readonly finish: (
      source: BackgroundCompactionSource,
      prepared: ProviderAdapter.ProviderAdapterV2PreparedCompaction,
    ) => Effect.Effect<boolean>;
    readonly has: (providerThreadId: ProviderThreadId) => Effect.Effect<boolean>;
    readonly dropWhere: (
      predicate: (source: BackgroundCompactionSource) => boolean,
    ) => Effect.Effect<ReadonlyArray<Entry>>;
  }
>()("t3/orchestration-v2/BackgroundCompactionService/BackgroundCompactions") {}

const sourceOf = (entry: Entry): BackgroundCompactionSource =>
  entry.state === "preparing" ? entry.source : entry;

export const layer = Layer.effect(
  BackgroundCompactions,
  Effect.gen(function* () {
    const entries = yield* Ref.make(new Map<ProviderThreadId, Entry>());
    // Untraced: the worker checks these on every domain event.
    return BackgroundCompactions.of({
      ready: Effect.fnUntraced(function* (providerThreadId) {
        const entry = (yield* Ref.get(entries)).get(providerThreadId);
        return entry?.state === "ready" ? entry : undefined;
      }),
      take: Effect.fnUntraced(function* (compaction) {
        return yield* Ref.modify(entries, (current) => {
          if (current.get(compaction.providerThreadId) !== compaction) return [false, current];
          const next = new Map(current);
          next.delete(compaction.providerThreadId);
          return [true, next];
        });
      }),
      begin: Effect.fnUntraced(function* (source) {
        return yield* Ref.modify(entries, (current) =>
          current.has(source.providerThreadId)
            ? [false, current]
            : [true, new Map(current).set(source.providerThreadId, { state: "preparing", source })],
        );
      }),
      finish: Effect.fnUntraced(function* (source, prepared) {
        return yield* Ref.modify(entries, (current) => {
          const entry = current.get(source.providerThreadId);
          if (entry?.state !== "preparing" || entry.source !== source) return [false, current];
          return [
            true,
            new Map(current).set(source.providerThreadId, { state: "ready", ...source, prepared }),
          ];
        });
      }),
      has: Effect.fnUntraced(function* (providerThreadId) {
        return (yield* Ref.get(entries)).has(providerThreadId);
      }),
      dropWhere: Effect.fnUntraced(function* (predicate) {
        return yield* Ref.modify(entries, (current) => {
          const dropped = [...current.values()].filter((entry) => predicate(sourceOf(entry)));
          if (dropped.length === 0) return [dropped, current];
          const next = new Map(current);
          for (const entry of dropped) next.delete(sourceOf(entry).providerThreadId);
          return [dropped, next];
        });
      }),
    });
  }),
);

/**
 * Prepares a provider's native compaction on a copy of a session while its turn keeps working,
 * once the session nears the provider's own compaction point. Turn start applies it.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const compactions = yield* BackgroundCompactions;

  const discard = Effect.fn("BackgroundCompactionService.discard")(function* (
    compaction: PreparedBackgroundCompaction,
  ) {
    const session = yield* providerSessions
      .get(compaction.providerSessionId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(session)) {
      yield* session.value.discardPreparedCompaction?.(compaction.prepared) ?? Effect.void;
    }
  });

  const prepare = Effect.fn("BackgroundCompactionService.prepare")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId | undefined;
      readonly runAttemptId: RunAttemptId;
      readonly providerThreadId: ProviderThreadId;
      readonly usedTokens: number;
      readonly unsupported: Set<ProviderThreadId>;
    }) {
      const runId =
        input.runId ??
        (yield* projections.getThreadRecords(input.threadId, ["attempts"], {
          attemptIds: [input.runAttemptId],
        })).attempts.find((attempt) => attempt.id === input.runAttemptId)?.runId;
      const run =
        runId === undefined ? undefined : yield* projections.getRun(input.threadId, runId);
      if (run?.status !== "running" || run.providerThreadId !== input.providerThreadId) return;
      const { providerThreads } = yield* projections.getThreadRecords(
        input.threadId,
        ["providerThreads"],
        { providerThreadIds: [input.providerThreadId] },
      );
      const providerThread = providerThreads.find(
        (candidate) => candidate.id === input.providerThreadId,
      );
      const sourceNativeThreadId = providerThread?.nativeThreadRef?.nativeId;
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        sourceNativeThreadId == null ||
        providerThread.nativeConversationHeadRef !== null
      )
        return;
      const session = yield* providerSessions.get(providerThread.providerSessionId);
      const prepareCompaction = Option.isSome(session)
        ? session.value.prepareCompaction
        : undefined;
      if (Option.isNone(session) || prepareCompaction === undefined) {
        input.unsupported.add(input.providerThreadId);
        return;
      }
      const source: BackgroundCompactionSource = {
        appThreadId: input.threadId,
        providerThreadId: providerThread.id,
        providerSessionId: providerThread.providerSessionId,
        providerInstanceId: run.providerInstanceId,
        sourceNativeThreadId,
        modelSelection: run.modelSelection,
        usedTokensAtCut: input.usedTokens,
      };
      if (!(yield* compactions.begin(source))) return;
      yield* Effect.logInfo("background compaction started", {
        threadId: input.threadId,
        providerThreadId: providerThread.id,
      });
      yield* Effect.uninterruptibleMask((restore) =>
        restore(prepareCompaction({ providerThread, modelSelection: run.modelSelection })).pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isSuccess(exit)
              ? compactions.finish(source, exit.value).pipe(
                  Effect.flatMap((kept) =>
                    kept
                      ? Effect.logInfo("background compaction ready", {
                          threadId: input.threadId,
                          providerThreadId: providerThread.id,
                        })
                      : discard({ ...source, prepared: exit.value }),
                  ),
                )
              : compactions
                  .dropWhere((candidate) => candidate === source)
                  .pipe(
                    Effect.andThen(
                      Effect.logWarning("background compaction failed", {
                        threadId: input.threadId,
                        providerThreadId: providerThread.id,
                        cause: exit.cause,
                      }),
                    ),
                  ),
          ),
        ),
      );
    },
    Effect.catchCause((cause) => Effect.logWarning("background compaction skipped", { cause })),
  );

  const start = Effect.fn("BackgroundCompactionService.start")(function* () {
    const preparing = yield* FiberMap.make<ProviderThreadId>();
    // Provider threads whose session cannot prepare one; a session change may add the ability.
    const unsupported = new Set<ProviderThreadId>();
    const onEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      const dropped = yield* compactions.dropWhere((source) =>
        invalidatesBackgroundCompaction(source, event),
      );
      for (const entry of dropped) {
        const providerThreadId = sourceOf(entry).providerThreadId;
        yield* FiberMap.remove(preparing, providerThreadId);
        if (entry.state === "ready") yield* discard(entry);
        yield* Effect.logInfo("background compaction dropped", {
          threadId: event.threadId,
          providerThreadId,
          eventType: event.type,
        });
      }
      if (
        event.type === "provider-session.attached" ||
        event.type === "provider-session.updated" ||
        event.type === "provider-session.detached"
      ) {
        unsupported.clear();
        return;
      }
      if (
        event.type !== "provider-turn.updated" ||
        event.payload.runAttemptId === null ||
        event.payload.status !== "running" ||
        !shouldPrepareBackgroundCompaction(event.payload.tokenUsage) ||
        unsupported.has(event.payload.providerThreadId) ||
        (yield* compactions.has(event.payload.providerThreadId))
      )
        return;
      yield* FiberMap.run(
        preparing,
        event.payload.providerThreadId,
        prepare({
          threadId: event.threadId,
          runId: event.runId,
          runAttemptId: event.payload.runAttemptId,
          providerThreadId: event.payload.providerThreadId,
          usedTokens: event.payload.tokenUsage?.usedTokens ?? 0,
          unsupported,
        }),
        { onlyIfMissing: true },
      );
    });
    yield* forkParked(Stream.runForEach(orchestrator.streamDomainEvents, onEvent));
  });

  return { start };
});
