import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentScope } from "../../state/session";
import {
  contextWindowSharePercent,
  deriveContextWindowBreakdown,
  formatContextWindowInputCacheDetail,
  type ContextWindowBreakdown,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly contextBreakdown?: ContextWindowBreakdown | null;
}

export type UsageTone = "error" | "warning" | null;

function limitTone(left: number): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20) return "warning";
  return null;
}

/** The selected provider's limit windows. Each row reads as room left and opens the usage page. */
export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);
  if (!resolved && quotas.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {resolved?.kind === "pool" ? (
          resolved.windows.map((window) => <PoolRow key={window.id} window={window} now={now} />)
        ) : resolved?.limits.needsUsageAccess && providerInstanceId !== null ? (
          <UsageAccessRow
            environmentId={environmentId}
            instanceId={providerInstanceId}
            providers={providers}
          />
        ) : (
          resolved &&
          (quotas.length === 0 || limitsNotice(resolved.limits) === null) && (
            <InstanceRows limits={resolved.limits} now={now} />
          )
        )}
        {quotas.map(({ key, accountLabel, window }) => (
          <LimitRow key={key} window={window} now={now} accountLabel={accountLabel} />
        ))}
      </div>
    </ThreadDetailsSection>
  );
}

function InstanceRows({
  limits,
  now,
}: {
  readonly limits: ServerProviderUsageLimits;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const notice = limitsNotice(limits, m);
  if (notice) {
    return (
      <UsageRow
        label={gt({ context: "usage limits row label" })`Limits`}
        fill={null}
        tone={null}
        value={gt`Unavailable`}
        description={[notice]}
        tooltip={<span className="text-foreground">{notice}</span>}
        opensUsage
      />
    );
  }
  return limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />);
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({
  usage,
  breakdown = null,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly breakdown?: ContextWindowBreakdown | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();
  const resolvedBreakdown = breakdown ?? deriveContextWindowBreakdown(usage, []);
  const maxTokens = resolvedBreakdown.maxTokens;
  const used =
    resolvedBreakdown.usedPercentage !== null ? Math.round(resolvedBreakdown.usedPercentage) : null;
  const tone: UsageTone =
    resolvedBreakdown.severity === "danger"
      ? "error"
      : resolvedBreakdown.severity === "warning"
        ? "warning"
        : null;
  const threshold = resolvedBreakdown.autoCompactThreshold;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = formatContextWindowTokens(resolvedBreakdown.usedTokens, formattingLocale);
  const value =
    maxTokens !== null
      ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, formattingLocale)}`
      : usedTokens;
  const ariaValue = used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`;
  const hasSnapshotCounters =
    resolvedBreakdown.inputTokens !== null ||
    resolvedBreakdown.cachedInputTokens !== null ||
    resolvedBreakdown.outputTokens !== null ||
    resolvedBreakdown.remainingTokens !== null;
  const latestTurnTotals = resolvedBreakdown.latestTurnTotals;

  const tooltipContent = (
    <>
      <span className="text-foreground">
        {used !== null
          ? gt`Context: ${{ used }}% used`
          : gt`Context: ${{ usedTokens }} tokens used`}
      </span>
      {maxTokens !== null ? (
        <span className="text-muted-foreground">
          {gt`${{ used: resolvedBreakdown.usedTokens.toLocaleString(formattingLocale) }} of ${{ max: maxTokens.toLocaleString(formattingLocale) }} tokens`}
        </span>
      ) : null}
      {threshold !== null && threshold > 0 ? (
        <span className="text-muted-foreground">
          {formatContextWindowCompactionMessage(threshold, m)}
        </span>
      ) : null}
    </>
  );

  const popoverContent = resolvedBreakdown.hasDetails ? (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">
          {used !== null
            ? gt`Context: ${{ used }}% used`
            : gt`Context: ${{ usedTokens }} tokens used`}
        </span>
        {maxTokens !== null ? (
          <span className="text-muted-foreground tabular-nums">
            {gt`${{ used: resolvedBreakdown.usedTokens.toLocaleString(formattingLocale) }} / ${{ max: maxTokens.toLocaleString(formattingLocale) }}`}
          </span>
        ) : null}
      </div>
      {used !== null ? (
        <div className="relative h-1 rounded-full bg-muted-foreground/25">
          {used > 0 ? (
            <span
              className={cn(
                "absolute inset-y-0 left-0 rounded-full",
                tone === "error"
                  ? "bg-error"
                  : tone === "warning"
                    ? "bg-warning"
                    : "bg-foreground/75",
              )}
              style={{ width: `max(${used}%, 6px)` }}
            />
          ) : null}
          {tick !== null ? (
            <span
              aria-hidden
              className="absolute -top-0.5 h-2 w-px -translate-x-1/2 bg-foreground/75"
              style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
            />
          ) : null}
        </div>
      ) : null}
      {hasSnapshotCounters ? (
        <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
          {resolvedBreakdown.inputTokens !== null ? (
            <ContextBreakdownRow
              label={gt`Input tokens`}
              tokens={resolvedBreakdown.inputTokens}
              percent={contextWindowSharePercent(resolvedBreakdown.inputTokens, maxTokens)}
              detail={formatContextWindowInputCacheDetail(
                {
                  cachedInputTokens: resolvedBreakdown.cachedInputTokens,
                  locale: formattingLocale,
                },
                m,
              )}
              locale={formattingLocale}
            />
          ) : resolvedBreakdown.cachedInputTokens !== null ? (
            <ContextBreakdownRow
              label={gt`Cached input`}
              tokens={resolvedBreakdown.cachedInputTokens}
              percent={contextWindowSharePercent(resolvedBreakdown.cachedInputTokens, maxTokens)}
              locale={formattingLocale}
            />
          ) : null}
          {resolvedBreakdown.outputTokens !== null ? (
            <ContextBreakdownRow
              label={gt`Output tokens`}
              tokens={resolvedBreakdown.outputTokens}
              percent={contextWindowSharePercent(resolvedBreakdown.outputTokens, maxTokens)}
              detail={
                resolvedBreakdown.reasoningOutputTokens !== null &&
                resolvedBreakdown.reasoningOutputTokens > 0
                  ? gt`incl. ${{ tokens: resolvedBreakdown.reasoningOutputTokens.toLocaleString(formattingLocale) }} reasoning`
                  : null
              }
              locale={formattingLocale}
            />
          ) : null}
          {resolvedBreakdown.remainingTokens !== null ? (
            <ContextBreakdownRow
              label={gt({ context: "context window remaining tokens row label" })`Remaining`}
              tokens={resolvedBreakdown.remainingTokens}
              percent={contextWindowSharePercent(resolvedBreakdown.remainingTokens, maxTokens)}
              locale={formattingLocale}
            />
          ) : null}
        </div>
      ) : null}
      {latestTurnTotals !== null ? (
        <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
          <span className="text-2xs font-medium text-muted-foreground">
            {gt`Latest turn total`}
          </span>
          {latestTurnTotals.inputTokens !== null ? (
            <ContextBreakdownRow
              label={gt`Input tokens`}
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
                  label={gt`Cached input`}
                  tokens={latestTurnTotals.cachedInputTokens}
                  percent={null}
                  locale={formattingLocale}
                />
              ) : null}
              {latestTurnTotals.cacheWriteTokens !== null ? (
                <ContextBreakdownRow
                  label={gt`Cache write`}
                  tokens={latestTurnTotals.cacheWriteTokens}
                  percent={null}
                  locale={formattingLocale}
                />
              ) : null}
            </>
          )}
          {latestTurnTotals.outputTokens !== null ? (
            <ContextBreakdownRow
              label={gt`Output tokens`}
              tokens={latestTurnTotals.outputTokens}
              percent={null}
              detail={
                latestTurnTotals.reasoningTokens !== null && latestTurnTotals.reasoningTokens > 0
                  ? gt`incl. ${{ tokens: latestTurnTotals.reasoningTokens.toLocaleString(formattingLocale) }} reasoning`
                  : null
              }
              locale={formattingLocale}
            />
          ) : null}
        </div>
      ) : null}
      {threshold !== null && threshold > 0 ? (
        <span className="border-t border-border/60 pt-1.5 text-muted-foreground">
          {formatContextWindowCompactionMessage(threshold, m)}
        </span>
      ) : null}
    </div>
  ) : undefined;

  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "context window row label" })`Context`}
          fill={used}
          tone={tone}
          tick={tick}
          muted
          value={value}
          ariaValue={ariaValue}
          tooltip={tooltipContent}
          popover={popoverContent}
        />
      </div>
    </ThreadDetailsSection>
  );
}

function ContextBreakdownRow({
  label,
  tokens,
  percent,
  detail = null,
  locale,
}: {
  readonly label: string;
  readonly tokens: number;
  readonly percent: number | null;
  readonly detail?: string | null;
  readonly locale: string | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-medium text-foreground/90 tabular-nums">
          {percent !== null
            ? gt`${{ tokens: tokens.toLocaleString(locale) }} (${{ percent }}%)`
            : tokens.toLocaleString(locale)}
        </span>
      </div>
      {detail ? <span className="text-end text-2xs text-muted-foreground">{detail}</span> : null}
    </div>
  );
}

function LimitRow({
  window,
  now,
  accountLabel,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
  readonly accountLabel?: string;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const details = [
    accountLabel || null,
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    window.resetsAt && resetsAt > now
      ? gt`Resets in ${{ duration: formatDuration(resetsAt - now, m) }} · ${{ time: formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m) }}`
      : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageRow
      label={window.label}
      fill={displayed}
      tone={limitTone(left)}
      tick={timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed)}
      value={`${displayed}%`}
      ariaValue={showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`}
      description={details}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {showUsed
              ? gt`${{ label: window.label }}: ${{ used: displayed }}% used`
              : gt`${{ label: window.label }}: ${{ left }}% left`}
          </span>
          {details.map((detail) => (
            <span key={detail} className="text-muted-foreground">
              {detail}
            </span>
          ))}
        </>
      }
    />
  );
}

function PoolRow({ window, now }: { readonly window: LimitPoolWindow; readonly now: number }) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = window.remainingPercent;
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const accounts = window.members.length;
  const from = poolSources(window);
  const sourceLabels = [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])];
  const next = nextPoolReset(window, now);
  const resetsAt = next?.member.window.resetsAt;
  const reset =
    next && resetsAt
      ? {
          duration: formatDuration(next.at - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const details = [
    window.pace ? m(PACE_LABEL[window.pace]) : null,
    next && reset
      ? accounts > 1
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageRow
      label={window.label}
      fill={displayed}
      tone={limitTone(left)}
      tick={
        window.paceRemainingPercent === null
          ? null
          : usageLimitDisplayPercent(window.paceRemainingPercent, showUsed)
      }
      value={`${displayed}%`}
      ariaValue={showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`}
      description={details}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {showUsed
              ? accounts > 1
                ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
                : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
              : accounts > 1
                ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
                : gt`${{ label: window.label }}: ${{ left }}% left`}
          </span>
          {details.map((detail) => (
            <span key={detail} className="text-muted-foreground">
              {detail}
            </span>
          ))}
        </>
      }
    />
  );
}

interface UsageRowProps {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader announces after the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly popover?: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page, or with `popover` it opens details on click. */
export function UsageRow({ popover, ...props }: UsageRowProps) {
  if (popover !== undefined) {
    return <UsageRowWithPopover {...props} popover={popover} />;
  }
  return <UsageRowTrigger {...props} hasPopover={false} isPopoverOpen={false} />;
}

function UsageRowWithPopover({
  popover,
  ...props
}: Omit<UsageRowProps, "popover"> & { readonly popover: ReactNode }) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <UsageRowTrigger {...props} hasPopover isPopoverOpen={popoverOpen} />
      <PopoverPopup side="left" sideOffset={16} width="sm" padding="compact">
        {popover}
      </PopoverPopup>
    </Popover>
  );
}

function UsageRowTrigger({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
  hasPopover,
  isPopoverOpen,
}: Omit<UsageRowProps, "popover"> & {
  readonly hasPopover: boolean;
  readonly isPopoverOpen: boolean;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const interactive = opensUsage || hasPopover;
  const rowProps = {
    "aria-label": gt`${{ label }}: ${{ value: ariaValue }}`,
    "aria-describedby": description.length > 0 ? descriptionId : undefined,
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 text-start outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      interactive
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip disabled={isPopoverOpen}>
      <TooltipTrigger
        render={
          hasPopover ? (
            <PopoverTrigger render={<button type="button" {...rowProps} />} />
          ) : opensUsage ? (
            <Link to="/usage" {...rowProps} />
          ) : (
            <div tabIndex={0} {...rowProps} />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "inline-flex items-center justify-end gap-1 text-end font-medium whitespace-nowrap tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          <span>{value}</span>
          {hasPopover ? (
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                "size-3 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none group-hover:text-foreground/80",
                isPopoverOpen && "rotate-180",
              )}
            />
          ) : null}
        </span>
        {description.length > 0 ? (
          <span id={descriptionId} hidden>
            {description.join(". ")}
          </span>
        ) : null}
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
