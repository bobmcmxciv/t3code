import {
  DEFAULT_SESSION_RELAY_SETTINGS,
  MAX_SESSION_RELAY_MAX_WAIT_MINUTES,
  MAX_SESSION_RELAY_THRESHOLD_PERCENT,
  MIN_SESSION_RELAY_MAX_WAIT_MINUTES,
  MIN_SESSION_RELAY_THRESHOLD_PERCENT,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";

import { DraftInput } from "../ui/draft-input";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow, SettingResetButton, SettingsSection } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function SessionRelaySettings() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const relay = settings.sessionRelay ?? DEFAULT_SESSION_RELAY_SETTINGS;

  const isDirty = !Equal.equals(relay, DEFAULT_SESSION_RELAY_SETTINGS);

  const patchRelay = (patch: Partial<typeof relay>) => {
    updateSettings({ sessionRelay: patch });
  };

  return (
    <SettingsSection id="session-relay" title={gt`Session relay`}>
      <SettingsRow
        serverScoped
        settingKeys={["sessionRelay"]}
        title={gt`Automatic session handoff`}
        description={gt`Automatically ask the agent to write a handover file and continue in a fresh thread when context approaches the limit.`}
        resetAction={
          isDirty ? (
            <SettingResetButton
              ariaLabel={gt`Reset session relay settings to default`}
              onClick={() => updateSettings({ sessionRelay: DEFAULT_SESSION_RELAY_SETTINGS })}
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["sessionRelay"]}
            checked={relay.enabled}
            onCheckedChange={(checked) => patchRelay({ enabled: Boolean(checked) })}
            aria-label={gt`Automatic session handoff`}
          />
        }
      />

      {relay.enabled ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["sessionRelay"]}
            title={gt`Context threshold (%)`}
            description={gt`Trigger handoff when context usage reaches this percentage of the model window.`}
            control={
              <DraftInput
                size="sm"
                type="number"
                min={MIN_SESSION_RELAY_THRESHOLD_PERCENT}
                max={MAX_SESSION_RELAY_THRESHOLD_PERCENT}
                className="w-24"
                value={String(relay.thresholdPercent)}
                onCommit={(next) =>
                  patchRelay({
                    thresholdPercent: clampInt(
                      next,
                      MIN_SESSION_RELAY_THRESHOLD_PERCENT,
                      MAX_SESSION_RELAY_THRESHOLD_PERCENT,
                      relay.thresholdPercent,
                    ),
                  })
                }
                aria-label={gt`Context threshold percentage`}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["sessionRelay"]}
            title={gt`Relay after compaction`}
            description={gt`Start a fresh successor thread automatically after context compaction completes.`}
            control={
              <ScopedSwitch
                settingKeys={["sessionRelay"]}
                checked={relay.relayAfterCompaction}
                onCheckedChange={(checked) =>
                  patchRelay({ relayAfterCompaction: Boolean(checked) })
                }
                aria-label={gt`Relay after compaction`}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["sessionRelay"]}
            title={gt`Handover file name`}
            description={gt`Workspace-relative file written before launching the successor thread.`}
            control={
              <DraftInput
                size="sm"
                className="w-48"
                value={relay.handoffFileName}
                onCommit={(next) => {
                  const trimmed = next.trim();
                  if (/^[A-Za-z0-9._-]+$/.test(trimmed)) {
                    patchRelay({ handoffFileName: trimmed });
                  }
                }}
                spellCheck={false}
                aria-label={gt`Handover file name`}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["sessionRelay"]}
            title={gt`Maximum handover wait (minutes)`}
            description={gt`Launch the successor thread even if the handover turn has not finished after this many minutes.`}
            control={
              <DraftInput
                size="sm"
                type="number"
                min={MIN_SESSION_RELAY_MAX_WAIT_MINUTES}
                max={MAX_SESSION_RELAY_MAX_WAIT_MINUTES}
                className="w-24"
                value={String(relay.maxWaitMinutes)}
                onCommit={(next) =>
                  patchRelay({
                    maxWaitMinutes: clampInt(
                      next,
                      MIN_SESSION_RELAY_MAX_WAIT_MINUTES,
                      MAX_SESSION_RELAY_MAX_WAIT_MINUTES,
                      relay.maxWaitMinutes,
                    ),
                  })
                }
                aria-label={gt`Maximum handover wait in minutes`}
              />
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["sessionRelay"]}
            title={gt`Archive source thread`}
            description={gt`Archive the previous thread automatically after its successor starts.`}
            control={
              <ScopedSwitch
                settingKeys={["sessionRelay"]}
                checked={relay.archiveSource}
                onCheckedChange={(checked) => patchRelay({ archiveSource: Boolean(checked) })}
                aria-label={gt`Archive source thread`}
              />
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
