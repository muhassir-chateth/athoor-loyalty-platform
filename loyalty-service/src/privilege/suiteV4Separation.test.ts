/**
 * Management Suite ↔ V4 separation (production gate requirement, 2026-12-13).
 *
 * The staff console (STAFF_CONSOLE_ENABLED / STAFF_OPERATIONS_ENABLED) and the
 * commercial rule set (PRIVILEGE_RULE_VERSION) must be switchable independently:
 * the Suite can go live while the store stays on the legacy programme, and V4
 * can be activated (or rolled back) without touching the console.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.js";
import { activeRuleVersion, isV4Active, legacyPool } from "./ruleVersion.js";
import { birthdayRewardEnabled } from "./v4Birthday.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const STAFF_AUTH = { STAFF_AUTH_SUPABASE_URL: "https://example.supabase.co", STAFF_AUTH_SUPABASE_ANON_KEY: "test-anon-key-not-a-secret-000000" };

const nonTestTs = (dir: string) =>
  readdirSync(join(SRC, dir)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => [f, readFileSync(join(SRC, dir, f), "utf8")] as const);

describe("Management Suite flags are independent of the V4 rule version", () => {
  const matrix = (["true", "false"] as const).flatMap((consoleOn) =>
    (["true", "false"] as const).flatMap((opsOn) => (["legacy", "GB-privilege-4.0"] as const).map((rules) => ({ consoleOn, opsOn, rules }))),
  );

  it.each(matrix)("console=$consoleOn operations=$opsOn rules=$rules", ({ consoleOn, opsOn, rules }) => {
    const env = { ...STAFF_AUTH, STAFF_CONSOLE_ENABLED: consoleOn, STAFF_OPERATIONS_ENABLED: opsOn, PRIVILEGE_RULE_VERSION: rules };
    const config = loadConfig(env);
    expect(config.staffConsole.enabled).toBe(consoleOn === "true");
    expect(config.staffConsole.operationsEnabled).toBe(opsOn === "true");
    expect(config.privilegeRuleVersion).toBe(rules);
    expect(isV4Active(env)).toBe(rules === "GB-privilege-4.0");
    expect(activeRuleVersion(env)).toBe(rules);
  });

  it("defaults: console off, operations off, legacy rules", () => {
    const config = loadConfig({});
    expect(config.staffConsole.enabled).toBe(false);
    expect(config.staffConsole.operationsEnabled).toBe(false);
    expect(config.privilegeRuleVersion).toBe("legacy");
    expect(isV4Active({})).toBe(false);
  });

  it("the console can run fully enabled on the legacy programme", () => {
    const env = { ...STAFF_AUTH, STAFF_CONSOLE_ENABLED: "true", STAFF_OPERATIONS_ENABLED: "true" };
    expect(loadConfig(env).staffConsole.enabled).toBe(true);
    expect(isV4Active(env)).toBe(false);
  });

  it("activating V4 does not switch on birthday automation", () => {
    expect(birthdayRewardEnabled({ PRIVILEGE_RULE_VERSION: "GB-privilege-4.0" })).toBe(false);
    expect(birthdayRewardEnabled({ PRIVILEGE_RULE_VERSION: "GB-privilege-4.0", STAFF_CONSOLE_ENABLED: "true" })).toBe(false);
    expect(birthdayRewardEnabled({ BIRTHDAY_REWARD_ENABLED: "true" })).toBe(true);
    const index = readFileSync(join(SRC, "index.ts"), "utf8");
    expect(index.indexOf("if (birthdayRewardEnabled())")).toBeGreaterThan(index.indexOf("if (isV4Active() && adminApiToken)"));
  });

  it("legacy rewards keep using every lot unless V4 is active", () => {
    const saved = process.env.PRIVILEGE_RULE_VERSION;
    try {
      delete process.env.PRIVILEGE_RULE_VERSION;
      expect(legacyPool()).toBeUndefined();
      process.env.PRIVILEGE_RULE_VERSION = "GB-privilege-4.0";
      expect(legacyPool()).toBe("legacy");
    } finally {
      if (saved === undefined) delete process.env.PRIVILEGE_RULE_VERSION;
      else process.env.PRIVILEGE_RULE_VERSION = saved;
    }
  });
});

describe("no code path couples the two switches", () => {
  it("Management Suite modules never read or switch the rule version", () => {
    for (const [file, text] of nonTestTs("admin")) {
      expect(text, `admin/${file}`).not.toMatch(/PRIVILEGE_RULE_VERSION|isV4Active|activeRuleVersion|privilegeRuleVersion/);
    }
  });

  it("V4 privilege modules never read the staff console or operations flags", () => {
    for (const [file, text] of nonTestTs("privilege")) {
      expect(text, `privilege/${file}`).not.toMatch(/STAFF_CONSOLE_ENABLED|STAFF_OPERATIONS_ENABLED|staffConsole|operationsEnabled/);
    }
  });

  it("boot wiring gates V4 routes on the rule version only and console services on the console flag only", () => {
    const index = readFileSync(join(SRC, "index.ts"), "utf8");
    for (const line of index.split("\n")) {
      if (/isV4Active\(\)/.test(line)) expect(line).not.toMatch(/staffConsole|operationsEnabled/);
      if (/config\.staffConsole\.(enabled|operationsEnabled)/.test(line)) expect(line).not.toMatch(/isV4Active|privilegeRuleVersion/);
    }
  });
});
