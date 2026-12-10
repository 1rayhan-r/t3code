import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  compactBeforeSendTokens,
  contextWindowSharePercent,
  deriveContextWindowBreakdown,
  deriveLatestContextWindowSnapshot,
  deriveThreadContextWindowBreakdown,
  formatContextWindowInputCacheDetail,
  resolveContextWindowSeverity,
} from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const claudeOtherHome = ProviderInstanceId.make("claude_other_home");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function sendInput(
  overrides: {
    readonly usedTokens?: number;
    readonly promptCacheTtlMs?: number;
    readonly now?: string;
    readonly settings?: Partial<ServerSettings>;
    readonly source?: ProviderInstanceId;
    readonly selected?: ProviderInstanceId;
    readonly onlyEarlierConversationUsage?: boolean;
    readonly unstartedFork?: boolean;
    readonly slashCommands?: ReadonlyArray<string>;
    readonly dismissed?: boolean;
    readonly heldQueue?: boolean;
    readonly pendingRequest?: boolean;
    readonly onlyCompactMessages?: boolean;
    readonly promptOutsideWindow?: boolean;
    readonly text?: string;
    readonly threadIdle?: boolean;
    readonly rewound?: boolean;
  } = {},
) {
  const source = overrides.source ?? claude;
  const sourceSelection = {
    instanceId: source,
    model: source === codex ? "gpt-5.4" : "claude-opus-4-6",
  };
  const providers = [
    { instanceId: claude, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeWork, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeOtherHome, driver: "claudeAgent", groupKey: "claude:~/.claude-other" },
    { instanceId: codex, driver: "codex", groupKey: "codex:~/.codex" },
  ].map(({ instanceId, driver, groupKey }) => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    continuation: { groupKey },
    slashCommands: (overrides.slashCommands ?? ["compact"]).map((name) => ({ name })),
  })) as unknown as ReadonlyArray<ServerProvider>;
  const providerThread = (id: string) => ({
    id: ProviderThreadId.make(id),
    driver: providers.find((provider) => provider.instanceId === source)!.driver,
    providerInstanceId: source,
    contextUsage: null,
    updatedAt: DateTime.makeUnsafe(lastTurnAt),
  });
  const visibleTurnItems =
    overrides.promptOutsideWindow === true
      ? [{ item: { type: "assistant_message", text: "Build fixed" } }]
      : [
          {
            item: {
              type: "user_message",
              runId: RunId.make("run-1"),
              text: overrides.onlyCompactMessages === true ? "/compact" : "Fix the build",
              attachments: [],
            },
          },
        ];
  const projection = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      providerInstanceId: source,
      modelSelection: sourceSelection,
      activeProviderThreadId: ProviderThreadId.make("provider-thread-current"),
    },
    providerThreads: [
      providerThread("provider-thread-earlier"),
      providerThread("provider-thread-current"),
    ],
    providerTurns: [
      {
        providerThreadId: ProviderThreadId.make(
          overrides.onlyEarlierConversationUsage === true
            ? "provider-thread-earlier"
            : "provider-thread-current",
        ),
        runAttemptId: "attempt-1",
        tokenUsage: {
          usedTokens: overrides.usedTokens ?? 293_611,
          updatedAt: lastTurnAt,
          ...(overrides.promptCacheTtlMs === undefined
            ? {}
            : { promptCacheTtlMs: overrides.promptCacheTtlMs }),
        },
      },
    ],
    runs: [
      {
        id: RunId.make("run-1"),
        ordinal: 1,
        providerInstanceId: source,
        modelSelection: sourceSelection,
        status: overrides.rewound === true ? "rolled_back" : "completed",
        startedAt: "2026-10-30T14:20:00.000Z",
        contextHandoffId: null,
      },
      ...(overrides.heldQueue === true
        ? [{ id: RunId.make("queued-run"), status: "queued", queueHeld: true, startedAt: null }]
        : []),
    ],
    attempts: [{ id: "attempt-1", runId: RunId.make("run-1") }],
    runtimeRequests: [
      ...(overrides.dismissed === true
        ? [
            {
              kind: "user_input",
              status: "resolved",
              answers: {
                [formatClaudeResumeCompactionQuestion({
                  ageMinutes: 90,
                  estimatedTokens: 250_000,
                })]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
              },
            },
          ]
        : []),
      ...(overrides.pendingRequest === true ? [{ kind: "approval", status: "pending" }] : []),
    ],
    visibleTurnItems,
  } as unknown as ThreadStructure;
  if (overrides.unstartedFork === true) {
    Object.assign(projection, {
      thread: {
        ...projection.thread,
        activeProviderThreadId: null,
        forkedFrom: { type: "run", threadId: "source-thread", runId: "source-run" },
      },
      runs: [],
      providerThreads: [],
      providerTurns: [],
      contextTransfers: [
        {
          type: "fork",
          targetThreadId: projection.thread.id,
          sourceThreadId: "source-thread",
          sourcePoint: { runId: "source-run" },
          sourceProviderInstanceId: source,
          status: "pending",
          sourceTokenUsage: { usedTokens: 293_611, updatedAt: lastTurnAt },
        },
      ],
    });
  }
  const selected = overrides.selected ?? claude;
  return {
    projection,
    visibleTurnItems: visibleTurnItems as never,
    selection: {
      instanceId: selected,
      model: selected === codex ? "gpt-5.4" : "claude-opus-4-6",
    },
    providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides.settings },
    text: overrides.text ?? "back again",
    threadIdle: overrides.threadIdle ?? true,
    now: overrides.now ?? returnedAt,
  };
}

describe("compactBeforeSendTokens", () => {
  it.each([
    { name: "a stale Claude thread over 200K", expected: true },
    { name: "within the fallback TTL", now: "2026-10-30T15:23:02.000Z", expected: false },
    { name: "under 200K", usedTokens: 150_000, expected: false },
    { name: "with idle compaction off", settings: { idleCompaction: "off" }, expected: false },
    { name: "on a Codex thread", source: codex, selected: codex, expected: false },
    {
      name: "after Claude's resume dialog was answered Don't ask again",
      dismissed: true,
      expected: false,
    },
    { name: "while the thread is working", threadIdle: false, expected: false },
    { name: "after the turn that filled it was rewound", rewound: true, expected: false },
  ] as const)("$name", ({ name: _name, expected, ...overrides }) => {
    expect(compactBeforeSendTokens(sendInput(overrides as Parameters<typeof sendInput>[0]))).toBe(
      expected ? 293_611 : null,
    );
  });
});

describe("deriveContextWindowBreakdown", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread-1");

  it("keeps snapshot counters unit-consistent and separates matching latest turn totals", () => {
    const updatedAt = "2026-10-30T14:25:00.000Z";
    const snapshot = deriveLatestContextWindowSnapshot([], {
      usedTokens: 52_000,
      maxTokens: 200_000,
      inputTokens: 50_000,
      cachedInputTokens: 40_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 500,
      updatedAt,
    });
    expect(snapshot?.source).toBe("turn-usage");

    const breakdown = deriveContextWindowBreakdown(
      snapshot!,
      [
        {
          providerThreadId,
          tokenUsage: {
            usedTokens: 52_000,
            maxTokens: 200_000,
            inputTokens: 50_000,
            cachedInputTokens: 40_000,
            outputTokens: 2_000,
            reasoningOutputTokens: 500,
            updatedAt,
          },
          turnTokenUsage: {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 240_000,
            cachedInputTokens: 180_000,
            cacheCreationTokens: 35_000,
            outputTokens: 9_000,
            reasoningTokens: 1_500,
          },
        },
      ],
      { id: providerThreadId },
    );

    expect(breakdown.inputTokens).toBe(50_000);
    expect(breakdown.cachedInputTokens).toBe(40_000);
    expect(breakdown.outputTokens).toBe(2_000);
    expect(breakdown.remainingTokens).toBe(148_000);
    expect(breakdown.severity).toBe("normal");
    expect(breakdown.latestTurnTotals).toEqual({
      inputTokens: 240_000,
      cachedInputTokens: 180_000,
      cacheWriteTokens: 35_000,
      outputTokens: 9_000,
      reasoningTokens: 1_500,
    });
    expect(contextWindowSharePercent(breakdown.inputTokens!, breakdown.maxTokens)).toBe(25);
    expect(contextWindowSharePercent(breakdown.outputTokens!, breakdown.maxTokens)).toBe(1);
    expect(contextWindowSharePercent(breakdown.remainingTokens!, breakdown.maxTokens)).toBe(74);
    expect(
      contextWindowSharePercent(breakdown.inputTokens!, breakdown.maxTokens)! +
        contextWindowSharePercent(breakdown.outputTokens!, breakdown.maxTokens)! +
        contextWindowSharePercent(breakdown.remainingTokens!, breakdown.maxTokens)!,
    ).toBe(100);
    expect(
      formatContextWindowInputCacheDetail({
        cachedInputTokens: breakdown.cachedInputTokens,
        locale: "en-US",
      }),
    ).toBe("incl. 40,000 cached");
    expect(
      formatContextWindowInputCacheDetail({
        cachedInputTokens: breakdown.latestTurnTotals!.cachedInputTokens,
        cacheWriteTokens: breakdown.latestTurnTotals!.cacheWriteTokens,
        locale: "en-US",
      }),
    ).toBe("incl. 180,000 cached, 35,000 cache write");
    expect(
      formatContextWindowInputCacheDetail({
        cachedInputTokens: null,
        cacheWriteTokens: 35_000,
        locale: "en-US",
      }),
    ).toBe("incl. 35,000 cache write");
    expect(
      formatContextWindowInputCacheDetail({
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        locale: "en-US",
      }),
    ).toBeNull();
  });

  it("does not leak Turn N-1 cumulative totals while Turn N is streaming", () => {
    const turn1At = "2026-10-30T14:20:00.000Z";
    const turn2At = "2026-10-30T14:25:00.000Z";
    const snapshot = deriveLatestContextWindowSnapshot([], {
      usedTokens: 60_000,
      maxTokens: 200_000,
      inputTokens: 59_000,
      cachedInputTokens: 45_000,
      outputTokens: 1_000,
      updatedAt: turn2At,
    });

    const breakdown = deriveContextWindowBreakdown(
      snapshot!,
      [
        {
          providerThreadId,
          tokenUsage: { usedTokens: 40_000, maxTokens: 200_000, updatedAt: turn1At },
          turnTokenUsage: {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 120_000,
            cacheCreationTokens: 25_000,
            outputTokens: 4_000,
          },
        },
        {
          providerThreadId,
          tokenUsage: {
            usedTokens: 60_000,
            maxTokens: 200_000,
            inputTokens: 59_000,
            cachedInputTokens: 45_000,
            outputTokens: 1_000,
            updatedAt: turn2At,
          },
        },
      ],
      { id: providerThreadId },
    );

    expect(breakdown.inputTokens).toBe(59_000);
    expect(breakdown.latestTurnTotals).toBeNull();
  });

  it("does not leak pre-compaction totals on compaction or local-command snapshots", () => {
    const turn1At = "2026-10-30T14:20:00.000Z";
    const compactedAt = DateTime.makeUnsafe("2026-10-30T14:25:00.000Z");
    const compactionSnapshot = deriveLatestContextWindowSnapshot(
      [
        {
          item: {
            type: "compaction",
            status: "completed",
            providerThreadId,
            afterTokenCount: 12_000,
            completedAt: compactedAt,
            updatedAt: compactedAt,
          } as never,
        },
      ],
      { usedTokens: 180_000, maxTokens: 200_000, updatedAt: turn1At },
      { id: providerThreadId, contextUsage: null, updatedAt: compactedAt },
    );
    expect(compactionSnapshot?.source).toBe("compaction");

    const compactionBreakdown = deriveContextWindowBreakdown(
      compactionSnapshot!,
      [
        {
          providerThreadId,
          tokenUsage: { usedTokens: 180_000, maxTokens: 200_000, updatedAt: turn1At },
          turnTokenUsage: {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 500_000,
            cacheCreationTokens: 50_000,
            outputTokens: 10_000,
          },
        },
      ],
      { id: providerThreadId },
    );
    expect(compactionBreakdown.source).toBe("compaction");
    expect(compactionBreakdown.inputTokens).toBeNull();
    expect(compactionBreakdown.latestTurnTotals).toBeNull();
    expect(compactionBreakdown.hasDetails).toBe(false);

    const localCommandAt = "2026-10-30T14:25:00.000Z";
    const localCommandSnapshot = deriveLatestContextWindowSnapshot([], {
      usedTokens: 12_000,
      maxTokens: 200_000,
      updatedAt: localCommandAt,
    });
    const localCommandBreakdown = deriveContextWindowBreakdown(
      localCommandSnapshot!,
      [
        {
          providerThreadId,
          tokenUsage: { usedTokens: 12_000, maxTokens: 200_000, updatedAt: localCommandAt },
          turnTokenUsage: {
            usageStatus: "complete",
            usageScope: "main_agent",
            hasSubagents: false,
            localCommand: true,
            inputTokens: 90_000,
            outputTokens: 1_000,
          },
        },
      ],
      { id: providerThreadId },
    );
    expect(localCommandBreakdown.latestTurnTotals).toBeNull();
    expect(localCommandBreakdown.hasDetails).toBe(false);
  });

  it("shares severity thresholds and thread projection breakdown derivation", () => {
    expect(resolveContextWindowSeverity(null)).toBe("normal");
    expect(resolveContextWindowSeverity(79.4)).toBe("normal");
    expect(resolveContextWindowSeverity(80)).toBe("warning");
    expect(resolveContextWindowSeverity(89.4)).toBe("warning");
    expect(resolveContextWindowSeverity(90)).toBe("danger");

    const input = sendInput({ usedTokens: 180_000 });
    const projection = {
      ...input.projection,
      providerTurns: [
        {
          providerThreadId: input.projection.thread.activeProviderThreadId!,
          tokenUsage: {
            usedTokens: 180_000,
            maxTokens: 200_000,
            inputTokens: 175_000,
            outputTokens: 5_000,
            updatedAt: lastTurnAt,
          },
        },
      ],
    } as unknown as ThreadStructure;
    const breakdown = deriveThreadContextWindowBreakdown(projection);
    expect(breakdown?.severity).toBe("danger");
    expect(breakdown?.remainingTokens).toBe(20_000);
    expect(breakdown?.hasDetails).toBe(true);
  });
});
