/** Stage C: classified synthetic members leave operational figures; protected records never do. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { PgConsoleReadSource } from "./consoleReads.js";
const url = process.env.V4_TEST_DATABASE_URL; const d = url ? describe : describe.skip;
d("test-data registry exclusions", () => {
  let pool: pg.Pool; const run = Math.random().toString(36).slice(2, 8); const ids: string[] = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    for (const n of [1, 2]) { const sid = 980000000000000 + Math.floor(Math.random() * 1e9);
      const id = (await pool.query(`INSERT INTO customers (shopify_customer_id, email, enrolled_at) VALUES ($1, $2, now()) RETURNING id::text`, [sid, `reg-${run}-${n}@example.test`])).rows[0].id; ids.push(id);
      const e = (await pool.query(`INSERT INTO ledger_entries (customer_id, entry_type, points, reason, source_event_id) VALUES ($1, 'adjust', 1000, 'registry test', 'test') RETURNING id`, [id])).rows[0].id;
      await pool.query(`INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, earned_at) VALUES ($1, $2, 1000, 1000, now())`, [id, e]); }
  });
  afterAll(async () => { await pool?.end(); });
  it("excludes synthetic, keeps protected", async () => {
    const reads = new PgConsoleReadSource(pool);
    const before = await reads.liabilities(); const ovBefore = await reads.overview();
    await pool.query(`INSERT INTO test_data_registry (entity_type, entity_ref, classification, reason, classified_by) VALUES ('loyalty_customer', $1, 'synthetic', 'test fixture', 'test'), ('loyalty_customer', $2, 'protected_pending_owner', 'possibly genuine', 'test')`, ids);
    const after = await reads.liabilities(); const ovAfter = await reads.overview();
    expect(before.legacy.points - after.legacy.points).toBe(1000); // only the synthetic member's 1,000 points leave
    expect(ovBefore.members.total - ovAfter.members.total).toBe(1);
  });
});
