import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
} from "@t3tools/client-runtime/queued-run-edit";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createQueueMutationStore,
  isQueueMutationBusy,
  resolveQueuedRunReorderTarget,
} from "@t3tools/client-runtime/state/thread-workflows";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { ChatAttachment, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useAssetUrl } from "../../state/assets";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { assetImageSource } from "../../lib/assetImageSource";
import { appAtomRegistry } from "../../state/atom-registry";
import { beginQueuedRunEdit, useQueuedRunEdit } from "../../state/queued-run-edit";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
  buildCancelQueuedRunCommand,
  buildReorderQueuedRunCommand,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";

const REMOVE_ACTION_WIDTH = 76;
const THUMBNAIL_LIMIT = 3;
const EMPTY_QUEUED_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-queue-count:empty"),
);

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type QueueAction = "steer" | "edit" | "moveUp" | "moveDown" | "remove";

function useThreadQueueWorkflow(target: QueueTarget) {
  return useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
}

export function useThreadQueuedCount(target: QueueTarget | null) {
  return useAtomValue(
    target === null ? EMPTY_QUEUED_COUNT_ATOM : environmentThreadDetails.queuedCountAtom(target),
  );
}

type QueuedRunMessage = NonNullable<
  NonNullable<ReturnType<typeof useThreadQueueWorkflow>>["queuedRuns"][number]["message"]
>;

/** Who sent a queued message, as its sent form shows it in the thread. */
function QueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const gt = useGT();
  const { attribution, scheduledTaskId } = resolveUserMessagePresentation(props.message);
  const senderThreadId = attribution === "agent" ? props.message.senderThreadId : undefined;
  // A linked environment's agent sent it from a thread there.
  const linkedSender = attribution === "agent" ? props.message.linkedSender : undefined;
  const senderShell = useQuietThreadShell(
    linkedSender ?? (senderThreadId ? scopeThreadRef(props.environmentId, senderThreadId) : null),
  );
  const tasks = useEnvironmentQuery(
    scheduledTaskId
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const sender =
    attribution === "automation"
      ? {
          icon: "calendar.badge.clock" as const,
          label:
            tasks.data?.tasks.find((task) => task.id === scheduledTaskId)?.title ?? gt`Automation`,
        }
      : attribution === "agent"
        ? {
            icon: "bubble.left.and.bubble.right" as const,
            label: senderShell?.title.trim() || linkedSender?.title.trim() || gt`Agent`,
          }
        : attribution === "t3code"
          ? { icon: null, label: gt`Sent by T3 Code` }
          : null;
  if (sender === null) return null;
  return (
    <View className="flex-row items-center gap-1">
      {sender.icon ? (
        <SymbolView
          name={sender.icon}
          size={11}
          weight="medium"
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      ) : null}
      <Text
        numberOfLines={1}
        className="min-w-0 shrink font-t3-medium text-2xs text-foreground-muted"
      >
        {sender.label}
      </Text>
    </View>
  );
}

export function ThreadQueueSheet({ route }: StaticScreenProps<QueueTarget>) {
  const target = route.params;
  return (
    <ThreadQueueSheetContent key={`${target.environmentId}:${target.threadId}`} target={target} />
  );
}

function ThreadQueueSheetContent({ target }: { readonly target: QueueTarget }) {
  const theme = useUniwindTheme();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const workflow = useThreadQueueWorkflow(target);
  const workspaceMissing = useMissingWorkspace(useQuietThreadShell(target)) !== null;
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const editing = useQueuedRunEdit(threadKey);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount: pendingRequests?.userInputs.length ?? 0,
    },
    m,
  );
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, "promote queued message");
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun, "remove queued message");
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun, "reorder queued message");
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, "resume queue");
  const resumeHeldQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const [mutationStore] = useState(createQueueMutationStore);
  const mutation = useSyncExternalStore(mutationStore.subscribe, mutationStore.getSnapshot);
  const isMutating = isQueueMutationBusy(mutation);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates in-flight queue mutation attempts on unmount
  useEffect(() => () => mutationStore.reset(), [mutationStore]);
  const formatFailureDescription = (error: unknown) =>
    errorDisplayMessage(error, m) ?? m(msg("Try again."));
  const queuedRuns = workflow?.queuedRuns ?? [];
  const queuedRunIds = queuedRuns.map(({ run }) => run.id);

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator once the server-side queue empties after it had runs
  useEffect(() => {
    if (queuedRuns.length > 0) {
      hadQueuedRuns.current = true;
      return;
    }
    if (hadQueuedRuns.current) navigation.goBack();
  }, [navigation, queuedRuns.length]);

  const act = async (runId: RunId, action: QueueAction) => {
    if (isQueueMutationBusy(mutationStore.getSnapshot())) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    if (index < 0) return;
    if (action === "edit") {
      if (editBlockedReason !== null) return;
      const entry = queuedRuns[index]!;
      void Haptics.selectionAsync();
      beginQueuedRunEdit(
        threadKey,
        {
          runId,
          messageId: entry.messageId,
          originalText: entry.text,
          modelSelection: entry.message?.followsThreadSelection
            ? (appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))?.projection
                .thread.modelSelection ?? entry.run.modelSelection)
            : entry.run.modelSelection,
          followsThreadSelection: entry.message?.followsThreadSelection === true,
          existingAttachments: entry.attachments,
          ...(entry.context ? { context: entry.context } : {}),
        },
        makeQueuedRunsAtom({
          threadId: target.threadId,
          snapshot: threadEnvironment.snapshotAtom(target.environmentId),
          detailStatus: environmentThreadDetails.statusAtom(target),
          runs: Atom.make(
            (get) => get(environmentThreadDetails.quietThreadAtom(target))?.projection.runs ?? null,
          ),
        }),
      );
      navigation.goBack();
      return;
    }
    if (action === "moveUp" || action === "moveDown") {
      const beforeRunId = resolveQueuedRunReorderTarget(
        queuedRunIds,
        runId,
        action === "moveUp" ? "up" : "down",
      );
      if (beforeRunId === undefined) return;
      const outcome = await mutationStore.run(
        { action: "reorder", runId },
        () => {
          void Haptics.selectionAsync();
          return reorder(buildReorderQueuedRunCommand({ ...target, runId, beforeRunId }));
        },
        formatFailureDescription,
      );
      if (outcome.status === "failed") {
        Dialog.alert(m(msg("Could not reorder queued message")), outcome.reason);
      }
      return;
    }
    if (action === "remove") {
      await mutationStore.run(
        { action: "remove", runId },
        () => {
          void Haptics.selectionAsync();
          return cancel(buildCancelQueuedRunCommand({ ...target, runId }));
        },
        formatFailureDescription,
      );
      return;
    }
    if (action !== "steer" || workspaceMissing) return;
    const canSendNow = workflow?.canSendNow === true;
    const targetActiveRunId =
      !canSendNow && workflow?.activeRun && workflow.canPromoteToSteer
        ? workflow.activeRun.id
        : null;
    if (!canSendNow && targetActiveRunId === null) return;
    const outcome = await mutationStore.run(
      { action: "send", runId },
      () => {
        void Haptics.selectionAsync();
        return canSendNow
          ? resume({ ...target, input: { threadId: target.threadId, runId } })
          : promote({
              ...target,
              input: {
                threadId: target.threadId,
                queuedRunId: runId,
                targetRunId: targetActiveRunId!,
              },
            });
      },
      formatFailureDescription,
    );
    if (outcome.status === "failed") {
      Dialog.alert(m(msg("Could not send queued message")), outcome.reason);
    }
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View className="gap-2 px-5 py-3">
          <Text className="text-sm text-foreground-muted">
            <T>Queue paused</T>
          </Text>
          <Button
            label={gt`Resume queue`}
            disabled={workspaceMissing || isMutating}
            onPress={async () => {
              if (workspaceMissing) return;
              const outcome = await mutationStore.run(
                { action: "resume-queue" },
                () =>
                  resumeHeldQueue({
                    ...target,
                    input: { threadId: target.threadId },
                  }),
                formatFailureDescription,
              );
              // A usage limit holds the queue until the composer's Resume thread continues the run.
              if (outcome.status === "failed") {
                Dialog.alert(gt`Could not resume queue`, outcome.reason);
              }
            }}
          />
        </View>
      ) : null}
      {editBlockedReason !== null && queuedRuns.length > 0 ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">{editBlockedReason}</Text>
      ) : null}
      {queuedRuns.length === 0 ? (
        <Text className="px-5 pt-6 text-center text-sm text-foreground-muted">
          <T>No messages waiting in this queue.</T>
        </Text>
      ) : null}
      {queuedRuns.map(({ run, text, attachments, context, message }, index) => {
        const controls = resolveThreadQueueRowControls({
          busy: isMutating,
          canPromoteToSteer:
            !workspaceMissing &&
            (workflow?.canPromoteToSteer ?? false) &&
            !queuedRuns[index]!.stopBlocksPromotion &&
            (!queuedRuns[index]!.startsOwnTurn || workflow?.promoteSkipsCompaction === true),
          canSendNow: !workspaceMissing && workflow?.canSendNow === true,
          editBlocked: editBlockedReason !== null,
          isEditing: editing?.runId === run.id,
          isGuestMessage: context?.guest !== undefined,
          text,
        });
        const title =
          controls.displayText || (attachments.length > 0 ? gt`Attachments` : gt`Queued message`);
        const showReorderControls = queuedRunIds.length >= 2;
        const canMoveUp = showReorderControls && !controls.isEditing && !isMutating && index > 0;
        const canMoveDown =
          showReorderControls &&
          !controls.isEditing &&
          !isMutating &&
          index < queuedRunIds.length - 1;
        return (
          <View key={run.id} className="flex-row items-center bg-sheet">
            <QueueRowSwipeable
              enabled={!isMutating && controls.canDismiss}
              background={theme["--color-sheet"]}
              onRemove={() => void act(run.id, "remove")}
            >
              <View className="mx-5 flex-row items-center border-b border-border">
                <Menu
                  accessibilityLabel={gt`Actions for queued message ${{ number: index + 1 }}`}
                  shouldOpenOnLongPress
                  style={{ flex: 1 }}
                  actions={[
                    ...(workflow?.canPromoteToSteer || workflow?.canSendNow
                      ? [
                          {
                            id: "steer",
                            title: gt`Send now`,
                            attributes: { disabled: !controls.canSend },
                            image: "arrow.up",
                          },
                        ]
                      : []),
                    ...(showReorderControls
                      ? [
                          {
                            id: "moveUp",
                            title: gt`Move up`,
                            attributes: { disabled: !canMoveUp },
                            image: "chevron.up",
                          },
                          {
                            id: "moveDown",
                            title: gt`Move down`,
                            attributes: { disabled: !canMoveDown },
                            image: "chevron.down",
                          },
                        ]
                      : []),
                    {
                      id: "edit",
                      title: gt({ context: "verb, menu action" })`Edit`,
                      attributes: { disabled: !controls.canEdit },
                      image: "pencil",
                    },
                    {
                      id: "remove",
                      title: gt({ context: "verb, menu action" })`Remove`,
                      attributes: { disabled: !controls.canDismiss, destructive: true },
                    },
                  ]}
                  onPressAction={({ nativeEvent }) =>
                    void act(run.id, nativeEvent.event as QueueAction)
                  }
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={title}
                    accessibilityHint={
                      controls.canEdit
                        ? gt`Opens this message in the composer for editing`
                        : (editBlockedReason ?? undefined)
                    }
                    disabled={!controls.canEdit}
                    onPress={() => void act(run.id, "edit")}
                    className="min-h-14 flex-row items-center gap-2.5 py-2.5 active:opacity-70"
                  >
                    <QueueAttachmentThumbnails
                      environmentId={target.environmentId}
                      attachments={attachments}
                      onPressPreview={setPreviewFile}
                    />
                    <View className="min-w-0 flex-1 gap-0.5">
                      {message ? (
                        <QueuedRunSender environmentId={target.environmentId} message={message} />
                      ) : null}
                      <Text
                        className={
                          controls.isEditing
                            ? "text-sm text-foreground-muted"
                            : "text-sm text-foreground"
                        }
                        numberOfLines={1}
                      >
                        {context?.guest === undefined ? null : (
                          <Text className="font-t3-medium text-adaptive-fuchsia-600-300">
                            {`${context.guest.name}  `}
                          </Text>
                        )}
                        {title}
                      </Text>
                    </View>
                    {controls.isEditing ? (
                      <Text className="shrink-0 text-2xs uppercase tracking-wide text-primary">
                        {gt({
                          context: "status badge on the queued message being edited",
                        })`Editing`}
                      </Text>
                    ) : null}
                  </Pressable>
                </Menu>
                {showReorderControls && !controls.isEditing ? (
                  <View className="shrink-0 flex-row items-center gap-0.5 pl-2">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Move queued message ${{ number: index + 1 }} up`}
                      hitSlop={6}
                      disabled={!canMoveUp}
                      onPress={() => void act(run.id, "moveUp")}
                      className="h-9 w-8 items-center justify-center rounded-full active:bg-subtle disabled:opacity-35"
                    >
                      <SymbolView
                        name="chevron.up"
                        size={14}
                        weight="semibold"
                        tintColorClassName="accent-foreground-muted"
                        type="monochrome"
                      />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Move queued message ${{ number: index + 1 }} down`}
                      hitSlop={6}
                      disabled={!canMoveDown}
                      onPress={() => void act(run.id, "moveDown")}
                      className="h-9 w-8 items-center justify-center rounded-full active:bg-subtle disabled:opacity-35"
                    >
                      <SymbolView
                        name="chevron.down"
                        size={14}
                        weight="semibold"
                        tintColorClassName="accent-foreground-muted"
                        type="monochrome"
                      />
                    </Pressable>
                  </View>
                ) : null}
                {workflow?.canPromoteToSteer || workflow?.canSendNow ? (
                  // Outside the edit row and full row height, so a near miss never opens the editor.
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Send now, queued message ${{ number: index + 1 }}`}
                    disabled={!controls.canSend}
                    onPress={() => void act(run.id, "steer")}
                    className="shrink-0 justify-center self-stretch pl-4 active:opacity-70 disabled:opacity-40"
                  >
                    <View className="min-h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-4">
                      <SymbolView
                        name="arrow.up"
                        size={13}
                        tintColorClassName="accent-primary-foreground"
                      />
                      <Text className="font-t3-medium text-sm text-primary-foreground">
                        <T>Send now</T>
                      </Text>
                    </View>
                  </Pressable>
                ) : null}
              </View>
            </QueueRowSwipeable>
          </View>
        );
      })}
    </ScrollView>
  );

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          title={gt({ context: "title of the queued messages sheet" })`Queued`}
          onClose={() => navigation.goBack()}
        />
        <ScreenContent>{content}</ScreenContent>
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </GestureHandlerRootView>
  );
}

function QueueRowSwipeable(props: {
  readonly enabled: boolean;
  readonly background: string;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const gt = useGT();
  const m = useMessages();
  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      // Require a clearly sideways swipe to avoid competing with sheet scroll.
      failOffsetY={[-12, 12]}
      containerStyle={{ backgroundColor: props.background, flex: 1 }}
      childrenContainerStyle={{ backgroundColor: props.background }}
      onSwipeableOpen={(direction) => {
        if (direction !== "right") return;
        swipeableRef.current?.close();
        props.onRemove();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
          disabled={!props.enabled}
          onPress={() => {
            swipeableRef.current?.close();
            props.onRemove();
          }}
          className="items-center justify-center bg-danger active:opacity-70 disabled:opacity-40"
          style={{ width: REMOVE_ACTION_WIDTH }}
        >
          <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
          <Text className="pt-1 text-2xs font-t3-medium text-danger-foreground">
            {gt({ context: "verb, menu action" })`Remove`}
          </Text>
        </Pressable>
      )}
    >
      {props.children}
    </ReanimatedSwipeable>
  );
}

function QueueAttachmentThumbnails(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const images = props.attachments.filter((attachment) => attachment.mimeType.startsWith("image/"));
  const gallery = images.map((attachment) => queueImagePreview(props.environmentId, attachment));
  const shown = images.slice(0, THUMBNAIL_LIMIT);
  const overflow = props.attachments.length - shown.length;
  if (props.attachments.length === 0) return null;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {shown.map((attachment) => (
        <QueueAttachmentThumbnail
          key={attachment.id}
          environmentId={props.environmentId}
          attachment={attachment}
          onPress={() =>
            props.onPressPreview({
              ...queueImagePreview(props.environmentId, attachment),
              gallery,
            })
          }
        />
      ))}
      {overflow > 0 ? (
        <View className="h-6 min-w-6 items-center justify-center rounded bg-subtle px-1">
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {shown.length === 0 ? `${overflow}` : `+${overflow}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function queueAttachmentResource(attachment: ChatAttachment) {
  return {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
}

function queueImagePreview(environmentId: EnvironmentId, attachment: ChatAttachment) {
  const resource = queueAttachmentResource(attachment);
  return {
    kind: "image",
    environmentId,
    resource,
    name: attachment.name,
    mimeType: attachment.mimeType,
    actionsSource: {
      name: attachment.name,
      mimeType: attachment.mimeType,
      environmentId,
      resource,
    },
  } as const;
}

function QueueAttachmentThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
  readonly onPress: () => void;
}) {
  const resource = queueAttachmentResource(props.attachment);
  const url = useAssetUrl(props.environmentId, resource);
  const gt = useGT();
  return (
    // Its own press target, so tapping an image previews it instead of editing the message.
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={gt`Open ${{ name: props.attachment.name }}`}
      hitSlop={6}
      onPress={props.onPress}
      className="active:opacity-70"
    >
      {url === null ? (
        <View className="h-6 w-6 rounded bg-subtle" />
      ) : (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          contentFit="cover"
          style={{ width: 24, height: 24, borderRadius: 4 }}
          accessibilityIgnoresInvertColors
        />
      )}
    </Pressable>
  );
}
