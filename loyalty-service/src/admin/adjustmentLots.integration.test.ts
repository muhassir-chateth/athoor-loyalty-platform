/**
 * Negative staff adjustments consume point lots (no later double deduction at expiry),
 * and an adjustment for an unknown customer is a foreign-key violation mapped to 404.
 * Runs when V4_TEST_DATABASE_URL points at a throwaway, fully migrated database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { applyAdjustment, isForeignKeyViolation } from "./adjustments.js";
import { LedgerRepository, type Queryable } from "../ledger/repository.js";
import { PgAuditTrailRecorder } from "./auditTrail.js";
import { runExpiryScan } from "../expiry/expiryScan.js";

const url = process.env.V4_TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const ADMIN = { adminUserId: "staff:lots-test", role: "manager" } as any;

d("negative adjustments and point lots (Postgres)", () => {
  let pool: pg.Pool;
  const tx = async <T>(work: (q: Queryable) => Promise<T>): Promise<T> => {
    const c = await pool.connect();
    try { await c.query("BEGIN"); const r = await work(c); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  };
  const deps = () => ({ repo: new LedgerRepository(pool), audit: new PgAuditTrailRecorder(pool), transactor: tx });
  const newCustomer = async () => (await pool.query(`INSERT INTO customers (shopify_customer_id, email, enrolled_at) VALUES ($1, $2, now()) RETURNING id::text`, [String(980000000000000 + Math.floor(Math.random() * 1e9)), `lots-${randomUUID().slice(0, 8)}@example.test`])).rows[0].id as string;
  const sums = async (id: string) => {
    const b = Number((await pool.query("SELECT COALESCE(SUM(points),0) s FROM ledger_entries WHERE customer_id=$1", [id])).rows[0].s);
    const l = Number((await pool.query("SELECT COALESCE(SUM(remaining_points),0) s FROM point_lots WHERE customer_id=$1", [id])).rows[0].s);
    return { balance: b, lots: l };
  };
  beforeAll(() => { pool = new pg.Pool({ connectionString: url, max: 4 }); });
  afterAll(async () => { await pool?.end(); });

  it("+1 then −1 leaves balance and spendable lots equal (net zero)", async () => {
    const id = await newCustomer();
    await applyAdjustment({ customerId: id, points: 50, reason: "seed" }, ADMIN, deps());
    await applyAdjustment({ customerId: id, points: 1, reason: "plus one" }, ADMIN, deps());
    await applyAdjustment({ customerId: id, points: -1, reason: "minus one" }, ADMIN, deps());
    expect(await sums(id)).toEqual({ balance: 50, lots: 50 });
  });

  it("a debit consumes the oldest lot first", async () => {
    const id = await newCustomer();
    await applyAdjustment({ customerId: id, points: 10, reason: "first" }, ADMIN, deps());
    await applyAdjustment({ customerId: id, points: 20, reason: "second" }, ADMIN, deps());
    await applyAdjustment({ customerId: id, points: -15, reason: "debit" }, ADMIN, deps());
    const lots = (await pool.query("SELECT original_points::int o, remaining_points::int r FROM point_lots WHERE customer_id=$1 ORDER BY earned_at, ctid", [id])).rows;
    expect(lots).toEqual([{ o: 10, r: 0 }, { o: 20, r: 15 }]);
  });

  it("a debit larger than the lots consumes only what exists and still posts the ledger debit", async () => {
    const id = await newCustomer();
    await applyAdjustment({ customerId: id, points: 5, reason: "small" }, ADMIN, deps());
    await applyAdjustment({ customerId: id, points: -8, reason: "large debit" }, ADMIN, deps());
    expect(await sums(id)).toEqual({ balance: -3, lots: 0 });
  });

  it("expiry after a debit no longer deducts the debited points again", async () => {
    const id = await newCustomer();
    await applyAdjustment({ customerId: id, points: 30, reason: "earn" }, ADMIN, deps());
    await applyAdjustment({ customerId: id, points: -30, reason: "reverse" }, ADMIN, deps());
    await pool.query("UPDATE point_lots SET expires_at = now() - interval '1 day' WHERE customer_id=$1", [id]);
    await runExpiryScan(new Date(), { repo: new LedgerRepository(pool), transactor: { transaction: tx } } as any);
    expect((await sums(id)).balance).toBe(0);
  });

  it("an unknown customer id raises a foreign-key violation (mapped to 404 by the route)", async () => {
    const err = await applyAdjustment({ customerId: randomUUID(), points: 1, reason: "nobody" }, ADMIN, deps()).catch((e) => e);
    expect(isForeignKeyViolation(err)).toBe(true);
  });
});
