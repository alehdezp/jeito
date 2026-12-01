import { loadNavigationAutomationConfig } from "./navigation-automation-config.ts";
import { resolvePreparedLane, type NavigationLane } from "./navigation-config.ts";

const LANES: { key: string; lane: NavigationLane }[] = [
  { key: "docs", lane: "docs" },
];

export async function compactNavigationLaneStatus(scope: string, options: { env?: Record<string, string | undefined> } = {}): Promise<string> {
  const env = options.env ?? process.env;
  const loaded = loadNavigationAutomationConfig({ env });
  const parts: string[] = [];
  for (const item of LANES) {
    const status = await resolvePreparedLane(scope, item.lane, { env }).catch(error => ({ ok: false as const, reason: String(error?.message ?? error) }));
    parts.push(`${item.key}${status.ok ? "✓" : laneMarker(status.reason)}`);
  }
  const auto = loaded.config.automation.mode !== "disabled" && loaded.config.automation.autoPrepareOnFirstBroadRequest ? "first-broad✓" : "first-broad–";
  const cloud = loaded.config.providers.allowCloud || loaded.config.providers.allowLLM ? ` cloud${loaded.config.providers.allowCloud && loaded.config.providers.allowLLM ? "✓" : "~"}` : "";
  return `Nav: ${parts.join(" ")} | auto:${auto}${cloud}`;
}

export function compactNavigationLaneLegend(): string {
  return "Nav legend: docs=QMD Markdown sections; Core code status is reported separately. ✓ ready, – missing/disabled, ! stale/error.";
}


function laneMarker(reason: string | undefined): string {
  const text = reason ?? "";
  if (/stale|freshness|invalid|error/i.test(text)) return "!";
  if (/disabled|not configured|without|missing/i.test(text)) return "–";
  return "–";
}
