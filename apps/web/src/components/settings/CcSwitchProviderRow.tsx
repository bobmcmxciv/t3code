import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

const NONE_VALUE = "__none__";

export interface CcSwitchProviderRowProps {
  readonly environmentId: EnvironmentId;
  readonly config: unknown;
  readonly onChange: (nextConfig: Record<string, unknown> | undefined) => void;
  readonly disabled?: boolean | undefined;
}

function asConfigRecord(config: unknown): Record<string, unknown> {
  if (typeof config === "object" && config !== null && !Array.isArray(config)) {
    return config as Record<string, unknown>;
  }
  return {};
}

export function CcSwitchProviderRow({
  environmentId,
  config,
  onChange,
  disabled = false,
}: CcSwitchProviderRowProps) {
  const gt = useGT();
  const { data } = useEnvironmentQuery(
    serverEnvironment.ccSwitchProviders({ environmentId, input: {} }),
  );

  const configRecord = asConfigRecord(config);
  const currentId =
    typeof configRecord.ccSwitchProviderId === "string"
      ? configRecord.ccSwitchProviderId.trim()
      : "";
  const providers = data?.providers ?? [];
  const available = data?.available === true && providers.length > 0;

  if (!available && currentId.length === 0) {
    return null;
  }

  const selectedProvider = providers.find((entry) => entry.id === currentId);
  const currentLabel =
    currentId.length === 0
      ? gt`None (Claude default)`
      : selectedProvider
        ? selectedProvider.isCurrent
          ? `${selectedProvider.name} (${gt`Current`})`
          : selectedProvider.name
        : currentId;

  const handleChange = (next: string | null) => {
    if (typeof next !== "string") return;
    const base = { ...configRecord };
    if (next === NONE_VALUE || next.trim().length === 0) {
      delete base.ccSwitchProviderId;
    } else {
      base.ccSwitchProviderId = next;
    }
    onChange(Object.keys(base).length > 0 ? base : undefined);
  };

  return (
    <SettingsRow
      title={gt`cc-switch profile`}
      description={gt`Read a Claude provider profile from ~/.cc-switch/cc-switch.db and inject its environment only for this instance without modifying ~/.claude/settings.json.`}
      control={
        <Select
          value={currentId.length > 0 ? currentId : NONE_VALUE}
          onValueChange={handleChange}
          disabled={disabled}
        >
          <SelectTrigger
            size="sm"
            className="w-full @min-[32rem]/settings-row:w-56"
            aria-label={gt`cc-switch profile`}
          >
            <SelectValue>{currentLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            <SelectItem value={NONE_VALUE}>{gt`None (Claude default)`}</SelectItem>
            {providers.map((provider) => (
              <SelectItem key={provider.id} value={provider.id}>
                {provider.isCurrent ? `${provider.name} (${gt`Current`})` : provider.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
