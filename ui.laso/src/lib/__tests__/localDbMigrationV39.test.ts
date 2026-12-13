import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  TEST_BRANCH,
  installRealDb,
  rawDb,
  resetTables,
} from "@/lib/__tests__/realDb";

const ORG = "2d060ef8-a302-447c-91f4-b2fd30268341";
const USER = "bae475d9-994a-4d5b-abb2-32aa4b082602";
const NOW = "2026-10-25T10:00:00.000Z";

type Migrate = (db: unknown) => Promise<void>;
let migrateV39: Migrate;
let getDb: () => Promise<unknown>;

function columns(table: string): string[] {
  return (rawDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .map((column) => column.name);
}

function insertSale(id: string, saleNumber: string): void {
  rawDb()
    .prepare(
      `INSERT INTO sales
         (id, organization_id, branch_id, sale_number, subtotal, total_amount,
          cashier_id, updated_at, created_at)
       VALUES (?,?,?,?,0,0,?,?,?)`,
    )
    .run(id, ORG, TEST_BRANCH, saleNumber, USER, NOW, NOW);
}

function state(id: string): string | undefined {
  const row = rawDb()
    .prepare("SELECT stock_effect_state FROM sales WHERE id = ?")
    .get(id) as { stock_effect_state: string } | undefined;
  return row?.stock_effect_state;
}

beforeAll(async () => {
  await installRealDb();
  const localDb = await import("@/lib/localDb");
  migrateV39 = localDb.migrate_v39 as Migrate;
  getDb = localDb.getDb;
});

beforeEach(() => {
  resetTables(["sales"]);
});

describe("migration v39 stock_effect_state", () => {
  it("adds the column to sales", () => {
    expect(columns("sales")).toContain("stock_effect_state");
  });

  it("marks pre-existing sales unknown and leaves new sales pending", async () => {
    rawDb().exec("DROP INDEX IF EXISTS idx_sales_stock_effect_state");
    rawDb().exec("ALTER TABLE sales DROP COLUMN stock_effect_state");
    rawDb().exec("CREATE TABLE IF NOT EXISTS sales_crr (id TEXT PRIMARY KEY)");
    rawDb().exec("PRAGMA user_version = 38");

    insertSale("legacy-sale", "LEGACY-1");
    expect(columns("sales")).not.toContain("stock_effect_state");

    await migrateV39(await getDb());

    expect(columns("sales")).toContain("stock_effect_state");
    expect(columns("sales_crr")).toContain("stock_effect_state");
    expect(state("legacy-sale")).toBe("unknown");

    insertSale("new-sale", "NEW-1");
    expect(state("new-sale")).toBe("pending");

    await migrateV39(await getDb());

    expect(state("legacy-sale")).toBe("unknown");
    expect(state("new-sale")).toBe("pending");
  });

  it("applies when sales_crr is absent, as on the affected device", async () => {
    rawDb().exec("DROP INDEX IF EXISTS idx_sales_stock_effect_state");
    rawDb().exec("ALTER TABLE sales DROP COLUMN stock_effect_state");
    rawDb().exec("DROP TABLE IF EXISTS sales_crr");
    rawDb().exec("PRAGMA user_version = 38");

    insertSale("legacy-no-crr", "LEGACY-NO-CRR");

    await migrateV39(await getDb());

    expect(columns("sales")).toContain("stock_effect_state");
    expect(columns("sales_crr")).toEqual([]);
    expect(state("legacy-no-crr")).toBe("unknown");
  });
});
