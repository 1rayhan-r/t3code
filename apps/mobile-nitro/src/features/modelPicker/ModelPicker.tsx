import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import {
  contextWindowSharePercent,
  deriveThreadContextWindowBreakdown,
  formatContextWindowInputCacheDetail,
  type ContextWindowBreakdown,
} from "@t3tools/client-runtime/state/context-window";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import {
  DEFAULT_SERVER_SETTINGS,
  managedRuntimeModeDenial,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderOptionDescriptor,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import {
  modelFavoriteChanges,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  createListDataSource,
  List,
  type ListRenderers,
  renderRoot,
  ScrollView,
  ScrollViewContent,
  Text,
  useRootContext,
  View,
  ViewController,
} from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useViewControllerSize } from "../../navigation/createSheetStackNavigator.tsx";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  defaultNewThreadModel,
  defaultNewThreadRuntimeMode,
  newChatDraftAtom,
} from "../../state/newChat.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  type ComposerSettings,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  selectThreadModel,
  setComposerRuntimeMode,
} from "../../state/threads.ts";
import { readIOSChromePosture } from "../../ui/chromePosture.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { SwitchGlyph } from "../settings/controls.tsx";
import {
  buildModelOptions,
  findModelOption,
  groupByProvider,
  type ModelOption,
  optionDescriptors,
  withOption,
} from "./modelOptions.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
export type DraftModelPickerTarget = {
  readonly kind: "draft";
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly selection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly onSelectModel: (selection: ModelSelection) => void;
  readonly onUpdateRuntimeMode: (runtimeMode: RuntimeMode) => void;
};
type PickerTarget = ThreadRef | DraftModelPickerTarget;
type Rail = "favorites" | string;

function isDraftTarget(target: PickerTarget | null): target is DraftModelPickerTarget {
  return target !== null && "kind" in target && target.kind === "draft";
}

// apps/mobile's RUNTIME_MODE_CHOICES labels.
export const RUNTIME_MODE_CHOICES: ReadonlyArray<{
  readonly mode: RuntimeMode;
  readonly label: string;
}> = [
  { mode: "approval-required", label: msg("Supervised") },
  { mode: "auto-accept-edits", label: msg("Auto-accept edits") },
  { mode: "auto", label: msg("Auto") },
  { mode: "full-access", label: msg("Full access") },
];

// The picker is one native sheet, reused: these say which thread or draft it edits and what it shows.
const targetAtom = Atom.make<PickerTarget | null>(null).pipe(Atom.keepAlive);
const queryAtom = Atom.make("").pipe(Atom.keepAlive);
/** The providers whose older models "Show more" has revealed, until the sheet opens again. */
const expandedLegacyAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
const contextExpandedAtom = Atom.make(false).pipe(Atom.keepAlive);
const railAtom = Atom.make<Rail | null>(null).pipe(Atom.keepAlive);
/**
 * A model picked in the sheet but not yet applied, with any options changed on it: the checkmark
 * applies it and closing discards it, as in apps/mobile. Runtime and the applied model's own
 * options still apply at once.
 */
const pendingAtom = Atom.make<{
  readonly selection: ModelSelection;
  /** The applied model's key when it was picked; another client changing it voids the pick. */
  readonly over: string | null;
} | null>(null).pipe(Atom.keepAlive);
/**
 * The folded iPhone Duo's sheet has its search field in the bar, under the title. The sheet keeps
 * the bar it opened with, so this is read as it opens, not followed through a fold.
 */
const searchInBarAtom = Atom.make(false).pipe(Atom.keepAlive);

/** The thread's model and permissions as the next message uses them: the composer's picks first. */
export function useThreadPicks(ref: ThreadRef | null) {
  const shell = useAtomValue(ref ? environmentThreadShells.threadShellAtom(ref) : NO_SHELL);
  const settings = useAtomValue(ref ? composerSettingsAtom(ref) : NO_SETTINGS);
  const config = useAtomValue(serverEnvironment.configValueAtom(ref?.environmentId ?? null));
  // A new-thread draft has no shell yet: its project and defaults stand in.
  const draft = useAtomValue(newChatDraftAtom);
  const draftProjectId =
    shell === null && draft !== null && draft.threadId === ref?.threadId ? draft.projectId : null;
  const projectId = shell?.projectId ?? draftProjectId;
  const project = useAtomValue(
    ref && projectId
      ? environmentProjects.projectAtom({ environmentId: ref.environmentId, projectId })
      : NO_PROJECT,
  );
  const selection: ModelSelection | null =
    settings.modelSelection ??
    (shell
      ? resolveUnstartedThreadModelSelection(shell, config?.providers ?? [], () =>
          defaultNewThreadModel(config, project),
        )
      : null) ??
    (draftProjectId ? defaultNewThreadModel(config, project) : null);
  const options = buildModelOptions(config, selection, projectId);
  const current = findModelOption(config, options, selection);
  return {
    hasShell: shell !== null,
    config,
    projectId,
    options,
    selection,
    current,
    runtimeMode:
      settings.runtimeMode ??
      shell?.runtimeMode ??
      (draftProjectId ? defaultNewThreadRuntimeMode(config, project) : "full-access"),
  };
}
const NO_SHELL = Atom.make(null);
const NO_QUIET_THREAD = Atom.make(null);
const NO_PROJECT = Atom.make(null);
const NO_SETTINGS = Atom.make<ComposerSettings>({});

function descriptor(descriptors: ReadonlyArray<ProviderOptionDescriptor>, id: string) {
  return descriptors.find((candidate) => candidate.id === id);
}

/** What the composer chip shows: the model's short name and its reasoning effort. */
export function useModelSummary(ref: ThreadRef) {
  const m = useMessages();
  const { current, selection } = useThreadPicks(ref);
  const effort = descriptor(optionDescriptors(current, selection), "effort");
  const effortValue = getProviderOptionCurrentValue(effort, selection);
  const effortLabel =
    effort?.type === "select"
      ? effort.options.find((option) => option.id === effortValue)?.label
      : undefined;
  return {
    driver: current?.driver ?? null,
    label: current?.shortName ?? selection?.model ?? m(msg("Model")),
    effortLabel,
  };
}

type RailRowMap = {
  rail: {
    readonly id: Rail;
    readonly driver: string | null;
    readonly selected: boolean;
  };
};

type MainRowMap = {
  header: {
    readonly title: string;
    readonly driver: string | null;
    readonly icon: string | null;
  };
  model: {
    readonly option: ModelOption;
    readonly selected: boolean;
    readonly favorite: boolean;
    readonly showProvider: boolean;
  };
  legacyToggle: {
    readonly providerKey: string;
    readonly expanded: boolean;
  };
  empty: {
    readonly message: string;
  };
  options: {
    readonly signature: string;
  };
};

type PickerActions = {
  readonly selectRail: (id: Rail) => void;
  readonly selectModel: (option: ModelOption) => void;
  /** Applies the picked model, if it is still one the sheet offers. */
  readonly confirm: () => void;
  readonly toggleLegacy: (providerKey: string) => void;
  readonly toggleFavorite: (option: ModelOption) => void;
  readonly setOption: (id: string, value: string | boolean) => void;
  readonly setRuntimeMode: (mode: RuntimeMode) => void;
  readonly toggleContextBreakdown: () => void;
};

/** The mounted sheet's actions, for its native checkmark. */
let sheetActions: RefObject<PickerActions> | undefined;

type OptionsState = {
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly selection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly runtimeModes: ReadonlyArray<{ readonly mode: RuntimeMode; readonly label: string }>;
  readonly currentModelLabel: string | null;
  readonly showModelSubtitle: boolean;
  readonly contextBreakdown: ContextWindowBreakdown | null;
  readonly contextExpanded: boolean;
};

const ActionsContext = createContext<React.RefObject<PickerActions> | null>(null);
const OptionsContext = createContext<OptionsState | null>(null);
/** How far the model list fades out above the pinned options. */
const OPTIONS_FADE = 20;
/** How far the lists fade out under a search field in the bar. */
const SEARCH_FADE = 12;
/** Below this much room (a phone in landscape) the options scroll at the end of the models. */
const PINNED_OPTIONS_MIN_HEIGHT = 400;

function RailItemView(props: RailRowMap["rail"]) {
  const theme = useTheme();
  const actions = useContext(ActionsContext);
  return (
    <View layout={{ alignItems: "center", paddingBottom: 6 }}>
      <Pressable
        onPress={() => actions?.current.selectRail(props.id)}
        layout={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}
        style={{
          background: props.selected ? theme.groupedCard : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        {props.driver === null ? (
          <Icon
            name="star.fill"
            size={20}
            color={props.selected ? theme.foreground : theme.secondary}
          />
        ) : (
          <ProviderIcon driver={props.driver} size={24} opacity={props.selected ? 1 : 0.72} />
        )}
      </Pressable>
    </View>
  );
}

const railRenderers: ListRenderers<RailRowMap> = {
  rail: ({ item }) => <RailItemView {...item.data} />,
};

function SectionHeaderView(props: MainRowMap["header"]) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      {props.icon !== null ? <Icon name={props.icon} size={13} color={theme.secondary} /> : null}
      {props.driver !== null ? <ProviderIcon driver={props.driver} size={15} /> : null}
      <Text
        fontSize={13}
        fontWeight="semibold"
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
      >
        {props.title}
      </Text>
    </View>
  );
}

function ModelRowView(props: MainRowMap["model"]) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 2 }}>
      <Pressable
        onPress={() => actions?.current.selectModel(props.option)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 4,
          minHeight: 48,
        }}
        style={{
          background: props.selected ? theme.groupedCard : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        {props.showProvider ? <ProviderIcon driver={props.option.driver} size={20} /> : null}
        <Text
          fontSize={16}
          fontWeight={props.selected ? "semibold" : "medium"}
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          ellipsizeMode="tail"
          layout={{ flexShrink: 1 }}
        >
          {props.option.label}
        </Text>
        {props.option.isDefault ? (
          <View
            layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
            style={{
              background: themeColorWithAlpha(
                theme.foreground,
                theme.appearance === "dark" ? 0.09 : 0.07,
              ),
              cornerRadius: 6,
            }}
          >
            <Text fontSize={11} fontWeight="semibold" color={theme.secondary}>
              {m(msg({ context: "badge on the default model" })`Default`)}
            </Text>
          </View>
        ) : null}
        {props.option.isLegacy ? (
          <View
            layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
            style={{
              background: themeColorWithAlpha(
                theme.foreground,
                theme.appearance === "dark" ? 0.08 : 0.05,
              ),
              cornerRadius: 6,
            }}
          >
            <Text fontSize={11} fontWeight="medium" color={theme.secondary}>
              {m(msg({ context: "badge on an older model" })`Legacy`)}
            </Text>
          </View>
        ) : null}
        <View layout={{ flexGrow: 1 }} />
        {props.selected ? <Icon name="checkmark" size={17} color={theme.primary} /> : null}
        <Pressable
          onPress={() => actions?.current.toggleFavorite(props.option)}
          layout={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}
        >
          <Icon
            name={props.favorite ? "star.fill" : "star"}
            size={18}
            color={props.favorite ? theme.warning : theme.tertiary}
          />
        </Pressable>
      </Pressable>
    </View>
  );
}

/** The web picker's "Show more" row: plain muted text in line with the model names. */
function LegacyToggleView(props: MainRowMap["legacyToggle"]) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 2 }}>
      <Pressable
        onPress={() => actions?.current.toggleLegacy(props.providerKey)}
        layout={{ justifyContent: "center", paddingLeft: 12, paddingRight: 12, minHeight: 44 }}
        style={{ cornerRadius: 12, cornerCurve: "continuous" }}
      >
        <Text fontSize={15} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {props.expanded
            ? m(msg({ context: "collapses the list of older models" })`Show less`)
            : m(msg({ context: "expands the list of older models" })`Show more`)}
        </Text>
      </Pressable>
    </View>
  );
}

function OptionMenuRow(props: {
  readonly label: string;
  readonly value: string;
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly on: boolean;
  }>;
  readonly onSelect: (id: string) => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 48,
        paddingLeft: 16,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
        {props.label}
      </Text>
      <View layout={{ flexGrow: 1 }} />
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {props.value}
      </Text>
      <Icon name="chevron.up.chevron.down" size={12} color={theme.tertiary} />
      <MenuOverlay
        accessibilityTitle={props.label}
        items={props.items.map((item) => ({ ...item, group: "" }))}
        onSelect={props.onSelect}
      />
    </View>
  );
}

function OptionToggleRow(props: {
  readonly label: string;
  readonly value: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => props.onChange(!props.value)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 48,
        paddingLeft: 16,
        paddingRight: 14,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Text
        fontSize={16}
        color={theme.foreground}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
      <View layout={{ flexGrow: 1 }} />
      <SwitchGlyph classic on={props.value} disabled={false} />
    </Pressable>
  );
}

function ContextBreakdownRow(props: {
  readonly label: string;
  readonly tokens: number;
  readonly percent: number | null;
  readonly detail?: string | null;
  readonly locale: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const formattedTokens = props.tokens.toLocaleString(props.locale);
  return (
    <View layout={{ gap: 2, paddingTop: 3, paddingBottom: 3 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
          {props.label}
        </Text>
        <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {props.percent !== null
            ? m(msg`${{ tokens: formattedTokens }} (${{ percent: props.percent }}%)`)
            : formattedTokens}
        </Text>
      </View>
      {props.detail ? (
        <Text fontSize={11} color={theme.muted} textAlign="end">
          {props.detail}
        </Text>
      ) : null}
    </View>
  );
}

function ContextWindowCardView(props: {
  readonly breakdown: ContextWindowBreakdown;
  readonly expanded: boolean;
  readonly hairline: string;
  readonly maxDetailsHeight?: number | undefined;
}) {
  const { breakdown, expanded, hairline } = props;
  const theme = useTheme();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();
  const actions = useContext(ActionsContext);
  const maxTokens = breakdown.maxTokens;
  const usedPercent =
    breakdown.usedPercentage !== null ? Math.round(breakdown.usedPercentage) : null;
  const usedLabel = formatTokens(breakdown.usedTokens, formattingLocale);
  const summaryValue =
    maxTokens !== null ? `${usedLabel} / ${formatTokens(maxTokens, formattingLocale)}` : usedLabel;
  const barColor =
    breakdown.severity === "danger"
      ? theme.danger
      : breakdown.severity === "warning"
        ? theme.warningForeground
        : theme.foreground;
  const barFill = usedPercent !== null && usedPercent > 0 ? Math.max(usedPercent, 3) : 0;
  const hasSnapshotCounters =
    breakdown.inputTokens !== null ||
    breakdown.cachedInputTokens !== null ||
    breakdown.outputTokens !== null ||
    breakdown.remainingTokens !== null;
  const latestTurnTotals = breakdown.latestTurnTotals;

  const summaryHeader = (
    <View layout={{ gap: 8, paddingLeft: 16, paddingRight: 14, paddingTop: 12, paddingBottom: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {usedPercent !== null
            ? m(msg`Context (${{ used: usedPercent }}%)`)
            : m(msg({ context: "context window row label" })`Context`)}
        </Text>
        <View layout={{ flexGrow: 1 }} />
        <Text fontSize={14} color={theme.muted} numberOfLines={1}>
          {summaryValue}
        </Text>
        {breakdown.hasDetails ? (
          <Icon
            name={expanded ? "chevron.up" : "chevron.down"}
            size={12}
            color={theme.iconSubtle}
          />
        ) : null}
      </View>
      {usedPercent !== null ? (
        <View
          layout={{ height: 4, flexDirection: "row", overflow: "hidden" }}
          style={{ background: theme.subtle, cornerRadius: 2 }}
        >
          {barFill > 0 ? (
            <View layout={{ flex: barFill }} style={{ background: barColor, cornerRadius: 2 }} />
          ) : null}
          <View layout={{ flex: 100 - barFill }} />
        </View>
      ) : null}
    </View>
  );

  const detailsBody = (
    <View layout={{ paddingLeft: 16, paddingRight: 14, paddingTop: 8, paddingBottom: 8 }}>
      {hasSnapshotCounters ? (
        <View>
          {breakdown.inputTokens !== null ? (
            <ContextBreakdownRow
              label={m(msg("Input tokens"))}
              tokens={breakdown.inputTokens}
              percent={contextWindowSharePercent(breakdown.inputTokens, maxTokens)}
              detail={formatContextWindowInputCacheDetail(
                {
                  cachedInputTokens: breakdown.cachedInputTokens,
                  locale: formattingLocale,
                },
                m,
              )}
              locale={formattingLocale}
            />
          ) : breakdown.cachedInputTokens !== null ? (
            <ContextBreakdownRow
              label={m(msg("Cached input"))}
              tokens={breakdown.cachedInputTokens}
              percent={contextWindowSharePercent(breakdown.cachedInputTokens, maxTokens)}
              locale={formattingLocale}
            />
          ) : null}
          {breakdown.outputTokens !== null ? (
            <ContextBreakdownRow
              label={m(msg("Output tokens"))}
              tokens={breakdown.outputTokens}
              percent={contextWindowSharePercent(breakdown.outputTokens, maxTokens)}
              detail={
                breakdown.reasoningOutputTokens !== null && breakdown.reasoningOutputTokens > 0
                  ? m(
                      msg`incl. ${{ tokens: breakdown.reasoningOutputTokens.toLocaleString(formattingLocale) }} reasoning`,
                    )
                  : null
              }
              locale={formattingLocale}
            />
          ) : null}
          {breakdown.remainingTokens !== null ? (
            <ContextBreakdownRow
              label={m(msg({ context: "context window remaining tokens row label" })`Remaining`)}
              tokens={breakdown.remainingTokens}
              percent={contextWindowSharePercent(breakdown.remainingTokens, maxTokens)}
              locale={formattingLocale}
            />
          ) : null}
        </View>
      ) : null}
      {latestTurnTotals !== null ? (
        <View>
          {hasSnapshotCounters ? (
            <View
              layout={{ height: 1, marginTop: 6, marginBottom: 6 }}
              style={{ background: hairline }}
            />
          ) : null}
          <Text fontSize={11} fontWeight="medium" color={theme.muted} layout={{ paddingBottom: 2 }}>
            {m(msg("Latest turn total"))}
          </Text>
          {latestTurnTotals.inputTokens !== null ? (
            <ContextBreakdownRow
              label={m(msg("Input tokens"))}
              tokens={latestTurnTotals.inputTokens}
              percent={null}
              detail={formatContextWindowInputCacheDetail(
                {
                  cachedInputTokens: latestTurnTotals.cachedInputTokens,
                  cacheWriteTokens: latestTurnTotals.cacheWriteTokens,
                  locale: formattingLocale,
                },
                m,
              )}
              locale={formattingLocale}
            />
          ) : (
            <>
              {latestTurnTotals.cachedInputTokens !== null ? (
                <ContextBreakdownRow
                  label={m(msg("Cached input"))}
                  tokens={latestTurnTotals.cachedInputTokens}
                  percent={null}
                  locale={formattingLocale}
                />
              ) : null}
              {latestTurnTotals.cacheWriteTokens !== null ? (
                <ContextBreakdownRow
                  label={m(msg("Cache write"))}
                  tokens={latestTurnTotals.cacheWriteTokens}
                  percent={null}
                  locale={formattingLocale}
                />
              ) : null}
            </>
          )}
          {latestTurnTotals.outputTokens !== null ? (
            <ContextBreakdownRow
              label={m(msg("Output tokens"))}
              tokens={latestTurnTotals.outputTokens}
              percent={null}
              detail={
                latestTurnTotals.reasoningTokens !== null && latestTurnTotals.reasoningTokens > 0
                  ? m(
                      msg`incl. ${{ tokens: latestTurnTotals.reasoningTokens.toLocaleString(formattingLocale) }} reasoning`,
                    )
                  : null
              }
              locale={formattingLocale}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );

  return (
    <View layout={{ gap: 6, paddingTop: 10 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", paddingLeft: 6 }}>
        <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
          {m(msg("Context window"))}
        </Text>
      </View>
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: 16,
          cornerCurve: "continuous",
        }}
      >
        {breakdown.hasDetails ? (
          <Pressable onPress={() => actions?.current.toggleContextBreakdown()}>
            {summaryHeader}
          </Pressable>
        ) : (
          summaryHeader
        )}
        {expanded && breakdown.hasDetails ? (
          <>
            <View layout={{ height: 1 }} style={{ background: hairline }} />
            {props.maxDetailsHeight === undefined ? (
              detailsBody
            ) : (
              <ScrollView layout={{ flex: undefined, maxHeight: props.maxDetailsHeight }}>
                <ScrollViewContent layout={{ flexDirection: "column" }}>
                  {detailsBody}
                </ScrollViewContent>
              </ScrollView>
            )}
          </>
        ) : null}
        {breakdown.autoCompactThreshold !== null && breakdown.autoCompactThreshold > 0 ? (
          <>
            <View layout={{ height: 1 }} style={{ background: hairline }} />
            <View layout={{ paddingLeft: 16, paddingRight: 14, paddingTop: 8, paddingBottom: 8 }}>
              <Text fontSize={11} color={theme.muted}>
                {m(
                  msg`Auto-compacts near ${{ tokens: formatTokens(breakdown.autoCompactThreshold, formattingLocale) }} tokens`,
                )}
              </Text>
            </View>
          </>
        ) : null}
      </View>
    </View>
  );
}

function OptionsCardView(props: {
  readonly state: OptionsState;
  readonly bottomInset: number;
  readonly pinnedMaxDetailsHeight?: number | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  const { state } = props;

  const hairline = themeColorWithAlpha(theme.foreground, theme.appearance === "dark" ? 0.1 : 0.08);
  const runtimeLabel = RUNTIME_MODE_CHOICES.find(
    (choice) => choice.mode === state.runtimeMode,
  )?.label;
  const runtimeTitle = m(msg({ context: "agent permission mode setting" })`Runtime`);

  const rows: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  for (const item of state.descriptors) {
    if (item.type === "select" && item.options.length > 0) {
      const selectedValue = getProviderOptionCurrentValue(item, state.selection) as
        | string
        | undefined;
      const valueLabel =
        item.options.find((option) => option.id === selectedValue)?.label ?? selectedValue ?? "";
      rows.push({
        key: `select:${item.id}`,
        node: (
          <OptionMenuRow
            label={item.label}
            value={valueLabel}
            items={item.options.map((option) => ({
              id: option.id,
              title: option.label,
              on: option.id === selectedValue,
            }))}
            onSelect={(id) => actions?.current.setOption(item.id, id)}
          />
        ),
      });
    } else if (item.type === "boolean") {
      const value = getProviderOptionCurrentValue(item, state.selection) === true;
      rows.push({
        key: `bool:${item.id}`,
        node: (
          <OptionToggleRow
            label={item.label}
            value={value}
            onChange={(next) => actions?.current.setOption(item.id, next)}
          />
        ),
      });
    }
  }
  rows.push({
    key: "runtime",
    node: (
      <OptionMenuRow
        label={runtimeTitle}
        value={runtimeLabel === undefined ? state.runtimeMode : m(runtimeLabel)}
        items={state.runtimeModes.map((choice) => ({
          id: choice.mode,
          title: m(choice.label),
          on: choice.mode === state.runtimeMode,
        }))}
        onSelect={(id) => {
          const choice = state.runtimeModes.find((candidate) => candidate.mode === id);
          if (choice) actions?.current.setRuntimeMode(choice.mode);
        }}
      />
    ),
  });

  return (
    <View
      layout={{
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 10,
        paddingBottom: 12 + props.bottomInset,
        gap: 6,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 6 }}>
        <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
          {m(msg("Options"))}
        </Text>
        {state.showModelSubtitle && state.currentModelLabel !== null ? (
          <Text
            fontSize={13}
            color={theme.tertiary}
            numberOfLines={1}
            iosRenderer="label"
            ellipsizeMode="tail"
            layout={{ flexShrink: 1 }}
          >
            {`· ${state.currentModelLabel}`}
          </Text>
        ) : null}
      </View>
      <View
        style={{
          background: theme.groupedCard,
          cornerRadius: 16,
          cornerCurve: "continuous",
        }}
      >
        {rows.map((row, index) => (
          <Fragment key={row.key}>
            {index === 0 ? null : (
              <View layout={{ height: 1, marginLeft: 16 }} style={{ background: hairline }} />
            )}
            {row.node}
          </Fragment>
        ))}
      </View>
      {state.contextBreakdown !== null ? (
        <ContextWindowCardView
          breakdown={state.contextBreakdown}
          expanded={state.contextExpanded}
          hairline={hairline}
          maxDetailsHeight={props.pinnedMaxDetailsHeight}
        />
      ) : null}
    </View>
  );
}

const mainRenderers: ListRenderers<MainRowMap> = {
  header: ({ item }) => <SectionHeaderView {...item.data} />,
  model: ({ item }) => <ModelRowView {...item.data} />,
  legacyToggle: ({ item }) => <LegacyToggleView {...item.data} />,
  empty: ({ item }) => <EmptyView message={item.data.message} />,
  options: () => <ListOptionsView />,
};

function ListOptionsView() {
  const state = useContext(OptionsContext);
  return state === null ? null : <OptionsCardView state={state} bottomInset={0} />;
}

function EmptyView(props: { readonly message: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={15} color={theme.secondary} layout={{ padding: 16 }}>
      {props.message}
    </Text>
  );
}

function ModelPickerContent() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("top", "bottom", "left", "right");
  const sheetSize = useViewControllerSize(useRootContext());
  const searchInBar = useAtomValue(searchInBarAtom);
  const target = useAtomValue(targetAtom);
  const query = useAtomValue(queryAtom);
  const expandedLegacy = useAtomValue(expandedLegacyAtom);
  const contextExpanded = useAtomValue(contextExpandedAtom);
  const railChoice = useAtomValue(railAtom);
  const threadTarget = isDraftTarget(target) ? null : target;
  const draftTarget = isDraftTarget(target) ? target : null;
  const threadPicks = useThreadPicks(threadTarget);
  const thread = useAtomValue(
    threadTarget && threadPicks.hasShell
      ? environmentThreadDetails.quietThreadAtom(threadTarget)
      : NO_QUIET_THREAD,
  );
  const contextBreakdown = deriveThreadContextWindowBreakdown(thread?.projection);
  const draftConfig = useAtomValue(
    serverEnvironment.configValueAtom(draftTarget?.environmentId ?? null),
  );
  const draftOptions = draftTarget
    ? buildModelOptions(draftConfig, draftTarget.selection, draftTarget.projectId)
    : [];
  const draftCurrent = draftTarget
    ? findModelOption(draftConfig, draftOptions, draftTarget.selection)
    : null;
  const config = draftTarget ? draftConfig : threadPicks.config;
  const options = draftTarget ? draftOptions : threadPicks.options;
  const appliedSelection = draftTarget ? draftTarget.selection : threadPicks.selection;
  const applied = draftTarget ? draftCurrent : threadPicks.current;
  const staged = useAtomValue(pendingAtom);
  const picked =
    staged !== null && staged.over === (applied?.key ?? null)
      ? findModelOption(config, options, staged.selection)
      : null;
  const pending = picked && picked.key !== applied?.key ? picked : null;
  // The sheet shows the picked model and its options until they are applied or discarded.
  const selection = pending && staged ? staged.selection : appliedSelection;
  const current = pending ?? applied;
  const runtimeMode = draftTarget ? draftTarget.runtimeMode : threadPicks.runtimeMode;

  const favorites = resolveModelPreferences(config?.settings ?? DEFAULT_SERVER_SETTINGS).favorites;
  const providers = config?.providers ?? [];
  // A favorite saved under an alias sits on its catalog row.
  const favoriteKeys = new Set(
    favorites.map(
      (favorite) => `${favorite.provider}:${resolveModelFavoriteSlug(providers, favorite)}`,
    ),
  );
  const groups = groupByProvider(options);
  const validRailChoice =
    railChoice !== null &&
    (railChoice === "favorites" || groups.some((group) => group.providerKey === railChoice))
      ? railChoice
      : null;
  const rail: Rail =
    validRailChoice ??
    (favoriteKeys.size > 0
      ? "favorites"
      : (current?.providerKey ?? groups[0]?.providerKey ?? "favorites"));
  const searching = query.trim().length > 0;
  const inRail = options.filter(
    (option) =>
      searching ||
      (rail === "favorites" ? favoriteKeys.has(option.key) : option.providerKey === rail),
  );
  // As on web, a provider lists its older models last, behind "Show more"; a favorite is never
  // older, the selected model always shows, and search and Favorites stay flat.
  const isOlder = (option: ModelOption) =>
    !searching && option.isLegacy && !favoriteKeys.has(option.key);
  const older = inRail.filter(isOlder);
  const legacyExpanded = expandedLegacy.has(rail);
  const hasFoldedModels = older.some((option) => option.key !== current?.key);
  const filtered = [
    ...inRail.filter((option) => !isOlder(option)),
    ...older.filter((option) => legacyExpanded || option.key === current?.key),
  ];
  const visible = searching
    ? rankModelPickerSearch(filtered, query, (option) => ({
        driverKind: option.driver,
        providerDisplayName: option.providerLabel,
        name: option.label,
        slug: option.selection.model,
        shortName: option.shortName,
        isFavorite: favoriteKeys.has(option.key),
      }))
    : filtered;

  const descriptors = optionDescriptors(current, selection);
  // Runtime applies at once, to the applied model, so a pick narrows the choices rather than
  // offering a mode the applied model lacks.
  const supportsRuntimeMode = (option: ModelOption | null, mode: RuntimeMode) =>
    option?.supportedRuntimeModes === undefined || option.supportedRuntimeModes.includes(mode);
  const runtimeModes = RUNTIME_MODE_CHOICES.filter(
    (choice) =>
      supportsRuntimeMode(current, choice.mode) &&
      supportsRuntimeMode(applied, choice.mode) &&
      (managedRuntimeModeDenial(config?.managedPolicy, choice.mode) === undefined ||
        choice.mode === runtimeMode),
  );

  const actionsRef = useRef<PickerActions>({
    selectRail: () => {},
    selectModel: () => {},
    confirm: () => {},
    toggleLegacy: () => {},
    toggleFavorite: () => {},
    setOption: () => {},
    setRuntimeMode: () => {},
    toggleContextBreakdown: () => {},
  });
  useLayoutEffect(() => {
    sheetActions = actionsRef;
    actionsRef.current = {
      selectRail: (id) => appAtomRegistry.set(railAtom, id),
      selectModel: (option) => {
        if (target === null || option.key === current?.key) return;
        // Back to the applied model drops the pick; another model starts from its own defaults.
        appAtomRegistry.set(
          pendingAtom,
          option.key === applied?.key
            ? null
            : { selection: option.selection, over: applied?.key ?? null },
        );
      },
      confirm: () => {
        if (target === null || pending === null || selection === null) return;
        if (isDraftTarget(target)) {
          appAtomRegistry.set(targetAtom, { ...target, selection });
          target.onSelectModel(selection);
          return;
        }
        selectThreadModel(target, selection);
      },
      toggleLegacy: (providerKey) => {
        const next = new Set(appAtomRegistry.get(expandedLegacyAtom));
        if (!next.delete(providerKey)) next.add(providerKey);
        appAtomRegistry.set(expandedLegacyAtom, next);
      },
      toggleFavorite: (option) => {
        const settings = config?.settings;
        if (target === null || !settings) return;
        void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
          environmentId: target.environmentId,
          input: {
            patch: {
              setModelFavorites: modelFavoriteChanges(
                providers,
                favorites,
                { provider: option.selection.instanceId, model: option.selection.model },
                !favoriteKeys.has(option.key),
              ),
              // A first write claims the list, as apps/mobile's migration does.
              ...(settings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
            },
          },
        });
      },
      setOption: (id, value) => {
        if (target === null || !selection) return;
        const nextSelection = withOption(selection, id, value);
        if (pending) {
          appAtomRegistry.set(pendingAtom, {
            selection: nextSelection,
            over: applied?.key ?? null,
          });
          return;
        }
        if (isDraftTarget(target)) {
          appAtomRegistry.set(targetAtom, { ...target, selection: nextSelection });
          target.onSelectModel(nextSelection);
          return;
        }
        selectThreadModel(target, nextSelection);
      },
      setRuntimeMode: (mode) => {
        if (target === null) return;
        if (isDraftTarget(target)) {
          appAtomRegistry.set(targetAtom, { ...target, runtimeMode: mode });
          target.onUpdateRuntimeMode(mode);
          return;
        }
        setComposerRuntimeMode(target, mode);
      },
      toggleContextBreakdown: () => {
        appAtomRegistry.set(contextExpandedAtom, !appAtomRegistry.get(contextExpandedAtom));
      },
    };
  });

  const [railDataSource] = useState(() =>
    createListDataSource<RailRowMap>({
      isContentEqualByType: {
        rail: (left, right) =>
          left.data.id === right.data.id &&
          left.data.driver === right.data.driver &&
          left.data.selected === right.data.selected,
      },
    }),
  );

  const [mainDataSource] = useState(() =>
    createListDataSource<MainRowMap>({
      isContentEqualByType: {
        header: (left, right) =>
          left.data.title === right.data.title &&
          left.data.driver === right.data.driver &&
          left.data.icon === right.data.icon,
        model: (left, right) =>
          left.data.option.key === right.data.option.key &&
          left.data.option.label === right.data.option.label &&
          left.data.option.isDefault === right.data.option.isDefault &&
          left.data.option.isLegacy === right.data.option.isLegacy &&
          left.data.selected === right.data.selected &&
          left.data.favorite === right.data.favorite &&
          left.data.showProvider === right.data.showProvider,
        legacyToggle: (left, right) =>
          left.data.providerKey === right.data.providerKey &&
          left.data.expanded === right.data.expanded,
        empty: (left, right) => left.data.message === right.data.message,
        options: (left, right) => left.data.signature === right.data.signature,
      },
    }),
  );

  const activeGroup =
    rail === "favorites" ? null : (groups.find((group) => group.providerKey === rail) ?? null);
  const showProviderOnRow = searching || rail === "favorites";
  const currentInVisibleRail =
    current !== null && visible.some((option) => option.key === current.key);
  const contextSignature =
    contextBreakdown === null
      ? ""
      : [
          contextExpanded ? "1" : "0",
          contextBreakdown.usedTokens,
          contextBreakdown.maxTokens ?? "",
          contextBreakdown.severity,
          contextBreakdown.inputTokens ?? "",
          contextBreakdown.cachedInputTokens ?? "",
          contextBreakdown.outputTokens ?? "",
          contextBreakdown.reasoningOutputTokens ?? "",
          contextBreakdown.remainingTokens ?? "",
          contextBreakdown.autoCompactThreshold ?? "",
          contextBreakdown.latestTurnTotals?.inputTokens ?? "",
          contextBreakdown.latestTurnTotals?.cachedInputTokens ?? "",
          contextBreakdown.latestTurnTotals?.cacheWriteTokens ?? "",
          contextBreakdown.latestTurnTotals?.outputTokens ?? "",
          contextBreakdown.latestTurnTotals?.reasoningTokens ?? "",
        ].join(",");
  const optionsSignature = [
    current?.key ?? "",
    currentInVisibleRail ? "1" : "0",
    runtimeMode,
    runtimeModes.map((choice) => choice.mode).join(","),
    descriptors
      .map((item) => `${item.id}=${String(getProviderOptionCurrentValue(item, selection) ?? "")}`)
      .join("|"),
    contextSignature,
  ].join("\0");
  const availableHeight = sheetSize.height - insets.top - insets.bottom;
  const minPinnedHeight =
    contextBreakdown !== null ? PINNED_OPTIONS_MIN_HEIGHT + 180 : PINNED_OPTIONS_MIN_HEIGHT;
  const pinsOptions = !searching && availableHeight >= minPinnedHeight;
  const pinnedMaxDetailsHeight = Math.max(
    88,
    Math.min(200, Math.floor((availableHeight - 360) * 0.5)),
  );

  const optionsState: OptionsState = {
    descriptors,
    selection,
    runtimeMode,
    runtimeModes,
    currentModelLabel: current?.shortName ?? selection?.model ?? null,
    showModelSubtitle: !currentInVisibleRail,
    contextBreakdown,
    contextExpanded,
  };

  const railItems = [
    {
      type: "rail" as const,
      key: "favorites",
      data: { id: "favorites" as Rail, driver: null, selected: rail === "favorites" },
    },
    ...groups.map((group) => ({
      type: "rail" as const,
      key: `provider:${group.providerKey}`,
      data: {
        id: group.providerKey as Rail,
        driver: group.driver as string | null,
        selected: rail === group.providerKey,
      },
    })),
  ];

  useEffect(() => {
    railDataSource.replaceData(railItems);
  }, [railDataSource, railItems]);

  const mainItems: Array<
    | { readonly type: "header"; readonly key: string; readonly data: MainRowMap["header"] }
    | { readonly type: "model"; readonly key: string; readonly data: MainRowMap["model"] }
    | {
        readonly type: "legacyToggle";
        readonly key: string;
        readonly data: MainRowMap["legacyToggle"];
      }
    | { readonly type: "empty"; readonly key: string; readonly data: MainRowMap["empty"] }
    | { readonly type: "options"; readonly key: string; readonly data: MainRowMap["options"] }
  > = [];

  if (!searching) {
    if (rail === "favorites") {
      mainItems.push({
        type: "header",
        key: "header:favorites",
        data: {
          title: m(msg({ context: "section heading for favorite models" })`Favorites`),
          driver: null,
          icon: "star.fill",
        },
      });
    } else if (activeGroup !== null) {
      mainItems.push({
        type: "header",
        key: `header:${activeGroup.providerKey}`,
        data: {
          title: activeGroup.providerLabel,
          driver: activeGroup.driver,
          icon: null,
        },
      });
    }
  }

  if (visible.length === 0 && !hasFoldedModels) {
    mainItems.push({
      type: "empty",
      key: "empty",
      data: {
        message: searching
          ? m(msg("No matching models"))
          : rail === "favorites"
            ? m(msg("No favorite models"))
            : m(msg("No available models")),
      },
    });
  } else {
    for (const option of visible) {
      mainItems.push({
        type: "model",
        key: `model:${option.key}`,
        data: {
          option,
          selected: option.key === current?.key,
          favorite: favoriteKeys.has(option.key),
          showProvider: showProviderOnRow,
        },
      });
    }
    if (hasFoldedModels) {
      mainItems.push({
        type: "legacyToggle",
        key: `legacyToggle:${rail}`,
        data: { providerKey: rail, expanded: legacyExpanded },
      });
    }
  }

  if (!searching && !pinsOptions) {
    mainItems.push({ type: "options", key: "options", data: { signature: optionsSignature } });
  }

  useEffect(() => {
    mainDataSource.replaceData(mainItems);
  }, [mainDataSource, mainItems]);

  if (target === null) return null;

  const dividerColor = themeColorWithAlpha(
    theme.foreground,
    theme.appearance === "dark" ? 0.1 : 0.08,
  );

  // One fade per edge across the whole sheet, in place of UIKit's per-list scroll edge effects:
  // those end at each list's bounds, which shows as a seam at the divider when one list is scrolled.
  const fadeIn = { start: { x: 0.5, y: 0 }, end: { x: 0.5, y: 1 } };

  return (
    <ActionsContext.Provider value={actionsRef}>
      <OptionsContext.Provider value={optionsState}>
        <View
          layout={{
            flex: 1,
            flexDirection: "row",
            paddingLeft: insets.left,
            paddingRight: insets.right,
          }}
          style={{ background: theme.screen }}
        >
          <View layout={{ width: 58 }}>
            <List
              dataSource={railDataSource}
              renderers={railRenderers}
              estimatedItemSize={50}
              showsVerticalScrollIndicator={false}
              contentPadding={{ top: 8, bottom: 12, left: 0, right: 0 }}
              layout={{ flex: 1 }}
            />
          </View>
          <View
            layout={{ width: 1, marginTop: insets.top + 8, marginBottom: insets.bottom + 8 }}
            style={{ background: dividerColor }}
          />
          {/* The models scroll in their own list; the options sit under it, outside any scroll view. */}
          <View layout={{ flex: 1 }}>
            <View layout={{ flex: 1 }}>
              <List
                dataSource={mainDataSource}
                renderers={mainRenderers}
                estimatedItemSize={50}
                contentPadding={{
                  top: 6,
                  bottom: pinsOptions ? OPTIONS_FADE : 16,
                  left: 0,
                  right: 0,
                }}
                layout={{ flex: 1 }}
              />
              {pinsOptions ? (
                <View
                  isUserInteractionEnabled={false}
                  layout={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: OPTIONS_FADE,
                  }}
                  style={{
                    background: {
                      type: "linear-gradient",
                      colors: [theme.screenClear, theme.screen],
                      ...fadeIn,
                    },
                  }}
                />
              ) : null}
            </View>
            {pinsOptions ? (
              <OptionsCardView
                state={optionsState}
                bottomInset={insets.bottom}
                pinnedMaxDetailsHeight={pinnedMaxDetailsHeight}
              />
            ) : null}
          </View>
          {insets.top > 0 ? (
            <View
              isUserInteractionEnabled={false}
              layout={{ position: "absolute", left: 0, right: 0, top: 0, height: insets.top }}
              style={{
                background: {
                  type: "linear-gradient",
                  colors: [theme.screen, theme.screenClear],
                  // Rows fade out behind a title, but would show through a search field.
                  locations: [searchInBar ? 1 - SEARCH_FADE / insets.top : 0.4, 1],
                  ...fadeIn,
                },
              }}
            />
          ) : null}
          {insets.bottom > 0 ? (
            <View
              isUserInteractionEnabled={false}
              layout={{ position: "absolute", left: 0, right: 0, bottom: 0, height: insets.bottom }}
              style={{
                background: {
                  type: "linear-gradient",
                  colors: [theme.screenClear, theme.screen],
                  locations: [0, 0.8],
                  ...fadeIn,
                },
              }}
            />
          ) : null}
        </View>
      </OptionsContext.Provider>
    </ActionsContext.Provider>
  );
}

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());
let sheet: ViewController | undefined;
let presentationToken = 0;

const confirmModelSheet = () => sheetActions?.current.confirm();

function presentModelSheet(target: PickerTarget): void {
  const token = ++presentationToken;
  appAtomRegistry.set(targetAtom, target);
  appAtomRegistry.set(queryAtom, "");
  appAtomRegistry.set(railAtom, null);
  appAtomRegistry.set(expandedLegacyAtom, new Set<string>());
  appAtomRegistry.set(pendingAtom, null);
  appAtomRegistry.set(contextExpandedAtom, false);
  appAtomRegistry.set(searchInBarAtom, readIOSChromePosture() === "duo-folded");
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ModelPickerContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Model")),
    mNow(msg("Find a model")),
    (text) => appAtomRegistry.set(queryAtom, text),
    () => {
      if (presentationToken !== token) return;
      appAtomRegistry.set(queryAtom, "");
      appAtomRegistry.set(targetAtom, null);
      appAtomRegistry.set(contextExpandedAtom, false);
    },
    confirmModelSheet,
  );
}

/** Opens the native model sheet for `ref`. Its React root is created once and reused. */
export function openModelPicker(ref: ThreadRef): void {
  presentModelSheet(ref);
}

/** Opens the native model sheet for an external draft (e.g. a scheduled task). */
export function openModelPickerForDraft(target: Omit<DraftModelPickerTarget, "kind">): void {
  presentModelSheet({ ...target, kind: "draft" });
}
