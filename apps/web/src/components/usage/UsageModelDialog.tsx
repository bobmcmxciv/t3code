import { T, useGT, useLocale, Var, plural, part } from "gt-react";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import {
  isModelCostUnknown,
  type MergedModelTotals,
  type ModelTotals,
} from "@t3tools/shared/usageMerge";

import { mergeAnsweredUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { UsageProviderChart, type UsageChartMetric } from "./UsageProviderChart";
import { UsageShareBar } from "./UsageShareBar";
import {
  cacheHitRate,
  costPerMillionTokens,
  costTypeSegments,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import { PROVIDER_PRESENTATION } from "./usageProviders";

export interface UsageChartWindow {
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly referenceTime: string | undefined;
  readonly hour12: boolean;
}

function isMergedModel(model: ModelTotals | MergedModelTotals): model is MergedModelTotals {
  return "sources" in model;
}

export function UsageModelDialog({
  model,
  environments,
  metric,
  chartWindow,
  onSetPrice,
  onClose,
}: {
  readonly model: ModelTotals | MergedModelTotals;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly metric: UsageChartMetric;
  readonly chartWindow: UsageChartWindow;
  readonly onSetPrice: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const mergedModel = isMergedModel(model) ? model : null;
  const sourceKeys = mergedModel
    ? new Set(mergedModel.sources.map((entry) => `${entry.provider}\0${entry.model}`))
    : null;
  const usage = mergeAnsweredUsage(environments, (bucket) =>
    sourceKeys !== null
      ? sourceKeys.has(`${bucket.provider}\0${bucket.model}`)
      : bucket.provider === model.provider && bucket.model === model.model,
  );
  const providers = mergedModel ? mergedModel.providers : [model.provider];
  const providerLabels = providers.map((entry) => PROVIDER_PRESENTATION[entry].label).join(", ");
  const costUnknown = isModelCostUnknown(model);
  const hitRate = cacheHitRate(model);
  const perMillion = costPerMillionTokens(model);
  const stats = [
    { label: gt`Cost`, value: costUnknown ? gt`Unpriced` : formatUsd(model.costUsd, locale) },
    { label: gt`Tokens`, value: formatTokens(model.totalTokens) },
    perMillion === null ? null : { label: gt`Per 1M tokens`, value: formatUsd(perMillion, locale) },
    hitRate === null ? null : { label: gt`Cache hit`, value: formatPercent(hitRate) },
  ].filter((stat) => stat !== null);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <span className="flex shrink-0 items-center gap-1">
              {providers.map((provider) => {
                const presentation = PROVIDER_PRESENTATION[provider];
                return (
                  <ProviderInstanceIcon
                    key={provider}
                    driverKind={presentation.driverKind}
                    displayName={presentation.label}
                    iconClassName="size-5"
                  />
                );
              })}
            </span>
            <DialogTitle>{model.model}</DialogTitle>
          </div>
          <DialogDescription>
            {providerLabels}
            {costUnknown ? "" : ` (${gt`${{ share: formatPercent(model.costShare) }} of cost`})`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-8">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
              {stats.map((stat) => (
                <div key={stat.label} className="flex min-w-0 flex-col gap-0.5">
                  <dt className="text-xs text-muted-foreground">{stat.label}</dt>
                  <dd className="text-2xl font-semibold text-foreground">{stat.value}</dd>
                </div>
              ))}
            </dl>

            {/* Unpriced cost is unknown, not zero, so its trend shows tokens. */}
            <UsageProviderChart
              providers={providers}
              days={chartWindow.days}
              daily={usage.daily}
              hours={chartWindow.hours}
              hourly={usage.hourly}
              metric={costUnknown ? "tokens" : metric}
              referenceTime={chartWindow.referenceTime}
              resolution={chartWindow.resolution}
              timeZone={chartWindow.timeZone}
              hour12={chartWindow.hour12}
            />

            {mergedModel && mergedModel.sources.length > 1 ? (
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  <T>Sources</T>
                </h3>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border text-right text-muted-foreground">
                      <th className="py-1.5 text-left font-normal">
                        <T>Source</T>
                      </th>
                      <th className="py-1.5 pl-4 font-normal">
                        <T>Cost</T>
                      </th>
                      <th className="py-1.5 pl-4 font-normal">
                        <T context="column heading, percentage share">Share</T>
                      </th>
                      <th className="py-1.5 pl-4 font-normal">
                        <T>Tokens</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {mergedModel.sources.map((source) => {
                      const sourcePresentation = PROVIDER_PRESENTATION[source.provider];
                      const sourceShare =
                        metric === "tokens"
                          ? model.totalTokens > 0
                            ? source.totalTokens / model.totalTokens
                            : 0
                          : model.costUsd > 0
                            ? source.costUsd / model.costUsd
                            : 0;
                      return (
                        <tr
                          key={`${source.provider}:${source.model}`}
                          className="border-b border-border/50 text-right text-muted-foreground tabular-nums"
                        >
                          <td className="py-1.5 text-left">
                            <span className="flex items-center gap-2 text-foreground">
                              <ProviderInstanceIcon
                                driverKind={sourcePresentation.driverKind}
                                displayName={sourcePresentation.label}
                                iconClassName="size-3.5"
                              />
                              <span>{source.model}</span>
                              <span className="text-muted-foreground">
                                ({sourcePresentation.label})
                              </span>
                            </span>
                          </td>
                          <td className="py-1.5 pl-4 text-foreground">
                            {isModelCostUnknown(source) ? (
                              <span className="text-muted-foreground">
                                <T>Unpriced</T>
                              </span>
                            ) : (
                              formatUsd(source.costUsd, locale)
                            )}
                          </td>
                          <td className="py-1.5 pl-4">{formatPercent(sourceShare)}</td>
                          <td className="py-1.5 pl-4">{formatTokens(source.totalTokens)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : null}

            <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
              {costUnknown ? null : (
                <UsageShareBar
                  label={gt`Cost by type`}
                  segments={costTypeSegments(usage.categoryCost)}
                  format={(value: number) => formatUsd(value, locale)}
                />
              )}
              <UsageShareBar
                label={gt`Tokens by type`}
                segments={tokenTypeSegments(model.tokens)}
                format={formatTokens}
              />
              {usage.speedCost.fast + usage.speedCost.ultrafast > 0 ? (
                <UsageShareBar
                  label={gt`Cost by speed`}
                  segments={speedCostSegments(usage.speedCost)}
                  format={(value: number) => formatUsd(value, locale)}
                  aside={<SpeedPremium premiumUsd={usage.speedCost.premium} />}
                />
              ) : null}
            </div>
          </div>
        </DialogPanel>
        {model.unpricedTokens > 0 ? (
          <DialogFooter variant="bare" className="items-center sm:justify-between">
            <span className="text-xs text-muted-foreground sm:flex-1">
              {gt`${plural(
                { n: Math.round(model.unpricedTokens) },
                {
                  one: part`${{ tokens: formatTokens(model.unpricedTokens) }} token has no known price`,
                  other: part`${{ tokens: formatTokens(model.unpricedTokens) }} tokens have no known price`,
                },
              )}`}
            </span>
            <Button onClick={onSetPrice}>
              <T>Set price</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

export function SpeedPremium({ premiumUsd }: { readonly premiumUsd: number }) {
  const locale = useLocale();
  return (
    <span className="text-xs text-muted-foreground">
      <T>
        Premium{" "}
        <span className="text-foreground tabular-nums">
          <Var>{formatUsd(premiumUsd, locale)}</Var>
        </span>
      </T>
    </span>
  );
}
