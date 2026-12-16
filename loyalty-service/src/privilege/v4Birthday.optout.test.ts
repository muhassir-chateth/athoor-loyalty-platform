import { describe, expect, it } from "vitest";
import { runBirthdayRewards, type BirthdayDeps } from "./v4Birthday.js";

type Member = { id: string; shopify_customer_id: string; birth_month: number; birth_day: number; birthday_messages: boolean };

/** A fake database that honours the candidate query's cursor, order and page size. */
function scenario(members: Member[], now = "2026-03-15T12:00:00Z") {
  const created: Array<{ code: string }> = [];
  const tags: Array<[string, string]> = [];
  const states: Array<[string, { code: string }]> = [];
  const grants = new Set<string>();
  const pages: Array<string | null> = [];
  const gateway = {
    eligibleVariants: async () => [{ gid: "gid://shopify/ProductVariant/1", sku: "MAL-GDA-50ML" }],
    findBirthdayCode: async (c: string) => (created.some((x) => x.code === c) ? "existing" : null),
    createBirthdayCode: async (d: { code: string }) => { created.push(d); return "new"; },
    tagBirthday: async (id: string, tag: string) => { tags.push([id, tag]); },
    writeState: async (id: string, value: { code: string }) => { states.push([id, value]); },
  };
  const query = async (q: string, params: unknown[]) => {
    if (q.includes("SELECT c.id")) {
      const [year, limit, after] = params as [number, number, string | null];
      pages.push(after);
      const rows = [...members]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .filter((m) => !grants.has(`${m.id}-${year}`) && (after === null || m.id > after))
        .slice(0, limit);
      return { rows, rowCount: rows.length };
    }
    if (q.includes("INSERT INTO birthday_grants")) {
      const key = (params as [string, number]).join("-");
      if (grants.has(key)) return { rows: [], rowCount: 0 };
      grants.add(key);
      return { rows: [{}], rowCount: 1 };
    }
    throw new Error("unknown query");
  };
  const deps = {
    gateway,
    now: () => new Date(now),
    transactor: { transaction: async (fn: (tx: unknown) => unknown) => fn({ query }) },
  } as unknown as BirthdayDeps;
  return { created, tags, states, grants, pages, run: (limit?: number) => runBirthdayRewards(deps, limit) };
}

const member = (n: number, over: Partial<Member> = {}): Member => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  shopify_customer_id: String(1000 + n),
  birth_month: 9,
  birth_day: 1,
  birthday_messages: true,
  ...over,
});

describe("Birthday note opt-out", () => {
  it("issues the reward but sends no email tag when the member switched the note off", async () => {
    const s = scenario([member(1, { birth_month: 3, birth_day: 15, birthday_messages: false })]);
    const r = await s.run();
    expect(r.issued).toBe(1);
    expect(s.created).toHaveLength(1);
    expect(s.states).toHaveLength(1);
    expect(s.states[0]![1].code).toBe(s.created[0]!.code);
    expect(s.tags).toEqual([]);
  });

  it("tags a member whose note is on (including the default for a member with no preference row)", async () => {
    const s = scenario([member(1, { birth_month: 3, birth_day: 15, birthday_messages: true })]);
    await s.run();
    expect(s.tags).toEqual([["1001", "athoor-birthday-2026"]]);
  });

  it("never tags an opted-out member on a later run in the same year", async () => {
    const s = scenario([member(1, { birth_month: 3, birth_day: 15, birthday_messages: false })]);
    await s.run();
    await s.run();
    expect(s.created).toHaveLength(1);
    expect(s.tags).toEqual([]);
  });

  it("keeps opt-out isolated: one member's choice does not affect another", async () => {
    const s = scenario([
      member(1, { birth_month: 3, birth_day: 15, birthday_messages: false }),
      member(2, { birth_month: 3, birth_day: 15, birthday_messages: true }),
    ]);
    await s.run();
    expect(s.created).toHaveLength(2);
    expect(s.tags).toEqual([["1002", "athoor-birthday-2026"]]);
  });
});

describe("Birthday candidate paging", () => {
  it("reaches an in-window member who sorts after 450 out-of-window members", async () => {
    const outOfWindow = Array.from({ length: 450 }, (_, i) => member(i + 1));
    const due = member(999, { birth_month: 3, birth_day: 15 });
    const s = scenario([...outOfWindow, due]);
    const r = await s.run(200);
    expect(r.checked).toBe(451);
    expect(r.issued).toBe(1);
    expect(s.tags).toEqual([[due.shopify_customer_id, "athoor-birthday-2026"]]);
    expect(s.pages).toHaveLength(3);
    expect(s.pages[0]).toBeNull();
  });

  it("stops after one page when there are fewer members than the page size", async () => {
    const s = scenario([member(1)]);
    await s.run(200);
    expect(s.pages).toEqual([null]);
  });
});
