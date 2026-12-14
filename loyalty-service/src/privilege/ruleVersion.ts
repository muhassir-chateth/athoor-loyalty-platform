/**
 * Which commercial rule set the service runs.
 *
 *   legacy            — the programme in production today (default; unchanged).
 *   GB-privilege-4.0  — THE ATHOOR PRIVILEGE V4.0 (owner specification v4.0 + Addendum 02).
 *
 * Read from PRIVILEGE_RULE_VERSION. Anything else fails fast at boot (config.ts),
 * so a typo can never silently switch a store between programmes.
 */
import { version as V4_VERSION } from "./policy.js";

export const LEGACY_RULES = "legacy" as const;
export const V4_RULES = V4_VERSION;
export type RuleVersion = typeof LEGACY_RULES | typeof V4_RULES;

export function parseRuleVersion(raw: string | undefined | null): RuleVersion {
  if (raw === undefined || raw === null || raw === "" || raw === LEGACY_RULES) return LEGACY_RULES;
  if (raw === V4_RULES) return V4_RULES;
  throw new Error(`PRIVILEGE_RULE_VERSION must be '${LEGACY_RULES}' or '${V4_RULES}'; received '${raw}'.`);
}

export function activeRuleVersion(env: NodeJS.ProcessEnv = process.env): RuleVersion {
  return parseRuleVersion(env.PRIVILEGE_RULE_VERSION);
}

export function isV4Active(env: NodeJS.ProcessEnv = process.env): boolean {
  return activeRuleVersion(env) === V4_RULES;
}

/** The lot pool legacy rewards and legacy clawbacks use: every lot before V4, legacy lots under V4. */
export function legacyPool(): "legacy" | undefined {
  return isV4Active() ? "legacy" : undefined;
}
