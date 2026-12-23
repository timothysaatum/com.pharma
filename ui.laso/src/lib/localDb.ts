/**
 * localDb.ts
 * ==========
 * Local SQLite database via tauri-plugin-sql.
 * Mirrors the server's schema for the tables the branch owns or caches.
 */

import type { Sale } from "@/types";
import { invoke } from "@tauri-apps/api/core";
import { refreshSellableForPairs } from "@/lib/sellableQty";

const IS_TAURI = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

interface ExecResult { rowsAffected: number; lastInsertId?: number }

export interface DbTransactionStatement {
  sql: string;
  values?: unknown[];
  expectedRows?: number;
  errorMessage?: string;
}

// Define a minimal interface for the Database object we use
export interface Database {
  execute(query: string, values?: unknown[]): Promise<ExecResult>;
  select<T>(query: string, values?: unknown[]): Promise<T>;
  execute_batch(query: string): Promise<void>;
  executeTransaction?(statements: DbTransactionStatement[]): Promise<ExecResult[]>;
  load(path: string): Promise<Database>;
}

/** Run a statement list atomically when the bridge supports it. */
export async function executeStatements(
  db: Database,
  statements: DbTransactionStatement[],
): Promise<ExecResult[]> {
  if (statements.length === 0) return [];
  if (db.executeTransaction && IS_TAURI) return db.executeTransaction(statements);
  const results: ExecResult[] = [];
  for (const statement of statements) {
    results.push(await db.execute(statement.sql, statement.values));
  }
  return results;
}

/** Mock database for browser environment */
const MockDb: Database = {
  execute: async () => ({ rowsAffected: 0 }),
  select: async <T>(_: string): Promise<T> => ([] as unknown as T),
  execute_batch: async (_: string) => {},
  executeTransaction: async () => {
    throw new Error("Durable offline checkout is available in the desktop app only.");
  },
  load: async () => MockDb,
};

let _db: Database | null = null;
// Caches the IN-FLIGHT initialization, not just the resolved connection.
// getDb() can be called concurrently — e.g. SyncEngine.start() fires
// loadPersistedQueueState() without awaiting it, then immediately calls
// sync(), which calls getDb() again while the first call's runMigrations()
// may still be running (a schema migration on a fresh/older device can take
// long enough to make this race easy to hit, not just theoretical). Every
// individual db.execute()/db.execute_batch() call is its own separate Tauri
// IPC round-trip, and the Rust-side connection Mutex is only held for one
// statement at a time — NOT for a whole logical "BEGIN ... COMMIT" spanning
// several awaited calls. Two concurrent callers, each stepping through their
// own multi-statement transaction one IPC call at a time, can interleave on
// the shared connection, and whichever side's statement lands while the
// other's transaction is still open fails with the raw SQLite error "cannot
// start a transaction within a transaction". Caching the in-flight promise
// (not just the eventual value) makes every concurrent caller await the
// SAME single initialization instead of racing a second one in underneath
// it — this is the actual fix; there was previously nothing serializing
// concurrent getDb() calls during startup.
let _dbPromise: Promise<Database> | null = null;

/** Get (or lazily open) the local database connection. */
export function getDb(): Promise<Database> {
  if (_db) return Promise.resolve(_db);
  if (_dbPromise) return _dbPromise;

  _dbPromise = initDb().catch((err) => {
    // Allow a later call to retry a fresh initialization instead of every
    // subsequent getDb() call for the rest of the session repeating the
    // same failure forever.
    _dbPromise = null;
    throw err;
  });
  return _dbPromise;
}

/**
 * Raised when a Tauri `invoke` into the local SQLite layer does not settle in
 * time. Callers can distinguish this from a genuine SQL error and surface a
 * retryable state instead of blocking forever.
 */
export class LocalDbTimeoutError extends Error {
  constructor(public readonly command: string, public readonly timeoutMs: number) {
    super(`Local database call "${command}" timed out after ${timeoutMs}ms`);
    this.name = "LocalDbTimeoutError";
  }
}

/** Hard ceiling for any single local-DB round trip. */
const LOCAL_DB_TIMEOUT_MS = 15_000;

/**
 * `invoke` with a hard timeout.
 *
 * A Tauri IPC promise can hang indefinitely when its callback id is dropped —
 * e.g. the webview reloaded while Rust was mid-operation. Without a ceiling
 * every caller inherits that hang: `withTimeout`'s cache fallback is not
 * itself bounded, so a stalled read leaves loaders spinning with no error.
 * Rejecting here converts a silent hang into a surfaced, retryable failure.
 */
async function invokeWithTimeout<T>(command: string, args: Record<string, unknown>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      invoke<T>(command, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new LocalDbTimeoutError(command, LOCAL_DB_TIMEOUT_MS)),
          LOCAL_DB_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function initDb(): Promise<Database> {
  if (!IS_TAURI) {
    console.warn("[localDb] Not running in Tauri environment, using MockDb.");
    _db = MockDb;
    return _db;
  }

  // Use rusqlite-backed Tauri commands instead of tauri-plugin-sql
  const db: Database = {
    execute: async (sql: string, values?: unknown[]): Promise<ExecResult> => {
      const result = await invokeWithTimeout<ExecResult>("db_execute", { sql, values: values ?? [] });
      return result;
    },
    select: async <T>(sql: string, values?: unknown[]): Promise<T> => {
      const result = await invokeWithTimeout<T>("db_select", { sql, values: values ?? [] });
      return result;
    },
    execute_batch: async (sql: string): Promise<void> => {
      await invokeWithTimeout<void>("db_execute_batch", { sql });
    },
    executeTransaction: async (
      statements: DbTransactionStatement[],
    ): Promise<ExecResult[]> => invokeWithTimeout<ExecResult[]>("db_execute_transaction", {
      statements: statements.map((statement) => ({
        sql: statement.sql,
        values: statement.values ?? [],
        expected_rows: statement.expectedRows ?? null,
        error_message: statement.errorMessage ?? null,
      })),
    }),
    load: async (_path: string): Promise<Database> => {
      // Connection is already opened by Rust setup; the path arg is ignored.
      await runMigrations(db);
      return db;
    },
  };

  try {
    await db.load("");
  } catch (err) {
    console.error("[localDb] Migration error:", err);
    throw err;
  }

  _db = db;
  return _db;
}

// ─────────────────────────────────────────────────────────────────────────────
// SCHEMA MIGRATIONS
// Each migration runs exactly once, tracked by user_version pragma.
// ─────────────────────────────────────────────────────────────────────────────

/** Highest schema version this build knows how to migrate to. Bump this
 * alongside adding a new migrate_vN. */
const MAX_KNOWN_SCHEMA_VERSION = 41;

/**
 * One-time repair for devices whose local DB was left in the specific
 * half-migrated state migrate_v15 could produce before it was wrapped in a
 * transaction: branch_inventory_crr exists (with data) but branch_inventory
 * does not, and user_version is still 14. Without this, such a device would
 * fail migrate_v15 forever on every launch (its INSERT ... FROM
 * branch_inventory errors because that table no longer exists) — the app
 * ships a fix for future migrations but the already-broken ones need this
 * one-time heal. Safe to call unconditionally: it's a no-op unless the
 * exact broken state is detected.
 */
export async function repairIncompleteV15Migration(db: Database, user_version: number): Promise<void> {
  if (user_version >= 15) return;
  const hasOld = await tableExists(db, "branch_inventory");
  const hasStaged = await tableExists(db, "branch_inventory_crr");
  if (!hasOld && hasStaged) {
    console.warn(
      "[localDb] Detected incomplete migrate_v15 (branch_inventory missing, " +
      "branch_inventory_crr present) — repairing before migrations run."
    );
    await db.execute("ALTER TABLE branch_inventory_crr RENAME TO branch_inventory");
  }
}

/**
 * Refuse to proceed if the local DB's schema is newer than this build
 * understands (e.g. a downgrade, or a device that synced its app but not
 * this component). Continuing would run the `ensure*Schema` repair
 * functions — which assume a schema shape this build knows about — against
 * an unknown newer schema, risking silent corruption. Failing loudly here
 * is safer: the caller already treats a migration failure as a blocking
 * sync/init error today.
 */
export async function guardAgainstSchemaDowngrade(_db: Database, user_version: number): Promise<void> {
  if (user_version > MAX_KNOWN_SCHEMA_VERSION) {
    throw new Error(
      `[localDb] Local database schema (v${user_version}) is newer than this app build ` +
      `supports (v${MAX_KNOWN_SCHEMA_VERSION}). Refusing to start to avoid corrupting data — ` +
      "please update the application."
    );
  }
}

let _migrationRunningPromise: Promise<void> | null = null;

/**
 * Apply every pending migration up to MAX_KNOWN_SCHEMA_VERSION.
 *
 * Exported for tests: building the real schema in a fixture by replaying the
 * production migration chain is the only way to assert against the exact DDL a
 * device ends up with. Hand-copied DDL in a test drifts silently.
 */
export async function runMigrations(db: Database): Promise<void> {
  if (_migrationRunningPromise) {
    return _migrationRunningPromise;
  }

  _migrationRunningPromise = (async () => {
    let lockAcquired = false;
    // If MockDb, user_version check will return empty or throw, so we guard.
    try {
        const initialRows = await db.select<{ user_version: number }[]>(
          "PRAGMA user_version"
        );
        let user_version = initialRows?.[0]?.user_version ?? 0;

        if (user_version >= MAX_KNOWN_SCHEMA_VERSION) {
          return;
        }

        try {
          await db.execute("CREATE TABLE IF NOT EXISTS _migration_lock (id INTEGER PRIMARY KEY)");
          for (let attempt = 0; attempt < 50; attempt++) {
            try {
              await db.execute("INSERT INTO _migration_lock (id) VALUES (1)");
              lockAcquired = true;
              break;
            } catch {
              await new Promise((r) => setTimeout(r, 100));
              const checkRows = await db.select<{ user_version: number }[]>("PRAGMA user_version");
              if ((checkRows?.[0]?.user_version ?? 0) >= MAX_KNOWN_SCHEMA_VERSION) {
                return;
              }
            }
          }
        } catch {}

        const rows = await db.select<{ user_version: number }[]>(
          "PRAGMA user_version"
        );
        user_version = rows?.[0]?.user_version ?? 0;

        await repairIncompleteV15Migration(db, user_version);
        await guardAgainstSchemaDowngrade(db, user_version);

        if (user_version < 1) await migrate_v1(db);
        if (user_version < 2) await migrate_v2(db);
        if (user_version < 3) await migrate_v3(db);
        if (user_version < 4) await migrate_v4(db);
        if (user_version < 5) await migrate_v5(db);
        if (user_version < 6) await migrate_v6(db);
        if (user_version < 7) await migrate_v7(db);
        if (user_version < 8) await migrate_v8(db);
        if (user_version < 9) await migrate_v9(db);
        if (user_version < 10) await migrate_v10(db);
        if (user_version < 11) await migrate_v11(db);
        if (user_version < 12) await migrate_v12(db);
        if (user_version < 13) await migrate_v13(db);
        if (user_version < 14) await migrate_v14(db);
        if (user_version < 15) await migrate_v15(db);
        if (user_version < 16) await migrate_v16(db);
        if (user_version < 17) await migrate_v17(db);
        if (user_version < 18) await migrate_v18(db);
        if (user_version < 19) await migrate_v19(db);
        if (user_version < 20) await migrate_v20(db);
        if (user_version < 21) await migrate_v21(db);
        if (user_version < 22) await migrate_v22(db);
        if (user_version < 23) await migrate_v23(db);
        if (user_version < 24) await migrate_v24(db);
        if (user_version < 25) await migrate_v25(db);
        if (user_version < 26) await migrate_v26(db);
        if (user_version < 27) await migrate_v27(db);
        if (user_version < 28) await migrate_v28(db);
        if (user_version < 29) await migrate_v29(db);
        if (user_version < 30) await migrate_v30(db);
        if (user_version < 31) await migrate_v31(db);
        if (user_version < 32) await migrate_v32(db);
        if (user_version < 33) await migrate_v33(db);
        if (user_version < 34) await migrate_v34(db);
        if (user_version < 35) await migrate_v35(db);
        if (user_version < 36) await migrate_v36(db);
        if (user_version < 37) await migrate_v37(db);
        if (user_version < 38) await migrate_v38(db);
        if (user_version < 39) await migrate_v39(db);
        if (user_version < 40) await migrate_v40(db);
        if (user_version < 41) await migrate_v41(db);
        await ensureAuditLogSchema(db);
        await ensurePrescriptionSchema(db);
    } catch (e) {
        const msg = (e && typeof e === "object" && "message" in e)
          ? (e as { message: unknown }).message
          : String(e);
        console.error("[localDb] Migration failed:", msg);
        throw e;
    } finally {
        if (lockAcquired) {
          try {
            await db.execute("DELETE FROM _migration_lock WHERE id = 1");
          } catch {}
        }
        _migrationRunningPromise = null;
    }
  })();

  return _migrationRunningPromise;
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION V1 — initial schema
// ─────────────────────────────────────────────────────────────────────────────

async function migrate_v1(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS drugs (
      id                TEXT PRIMARY KEY,
      organization_id   TEXT NOT NULL,
      name              TEXT NOT NULL,
      generic_name      TEXT,
      brand_name        TEXT,
      sku               TEXT,
      barcode           TEXT,
      category_id       TEXT,
      drug_type         TEXT NOT NULL DEFAULT 'otc',
      dosage_form       TEXT,
      strength          TEXT,
      manufacturer      TEXT,
      supplier          TEXT,
      requires_prescription           INTEGER NOT NULL DEFAULT 0,
      controlled_substance_schedule   TEXT,
      ndc_code                        TEXT,
      unit_price                      REAL NOT NULL,
      cost_price                      REAL,
      markup_percentage               REAL,
      tax_rate                        REAL NOT NULL DEFAULT 0,
      reorder_level                   INTEGER NOT NULL DEFAULT 10,
      reorder_quantity                INTEGER NOT NULL DEFAULT 50,
      max_stock_level                 INTEGER,
      unit_of_measure                 TEXT NOT NULL DEFAULT 'unit',
      description                     TEXT,
      usage_instructions              TEXT,
      side_effects                    TEXT,
      contraindications               TEXT,
      storage_conditions              TEXT,
      is_active                       INTEGER NOT NULL DEFAULT 1,
      is_deleted        INTEGER NOT NULL DEFAULT 0,
      sync_status       TEXT NOT NULL DEFAULT 'synced',
      sync_version      INTEGER NOT NULL DEFAULT 1,
      synced_at         TEXT,
      updated_at        TEXT NOT NULL,
      created_at        TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS drug_categories (
      id              TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      name            TEXT NOT NULL,
      description     TEXT,
      parent_id       TEXT,
      path            TEXT,
      level           INTEGER NOT NULL DEFAULT 0,
      is_deleted      INTEGER NOT NULL DEFAULT 0,
      sync_status     TEXT NOT NULL DEFAULT 'synced',
      sync_version    INTEGER NOT NULL DEFAULT 1,
      synced_at       TEXT,
      updated_at      TEXT NOT NULL,
      created_at      TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS price_contracts (
      id                        TEXT PRIMARY KEY,
      organization_id           TEXT NOT NULL,
      contract_code             TEXT NOT NULL,
      contract_name             TEXT NOT NULL,
      contract_type             TEXT NOT NULL,
      is_default_contract       INTEGER NOT NULL DEFAULT 0,
      discount_type             TEXT NOT NULL DEFAULT 'percentage',
      discount_percentage       REAL NOT NULL DEFAULT 0,
      applies_to_prescription_only INTEGER NOT NULL DEFAULT 0,
      applies_to_otc            INTEGER NOT NULL DEFAULT 1,
      applies_to_all_branches   INTEGER NOT NULL DEFAULT 1,
      applicable_branch_ids     TEXT NOT NULL DEFAULT '[]',
      effective_from            TEXT NOT NULL,
      effective_to              TEXT,
      requires_verification     INTEGER NOT NULL DEFAULT 0,
      requires_approval         INTEGER NOT NULL DEFAULT 0,
      daily_usage_limit         INTEGER,
      per_customer_usage_limit  INTEGER,
      insurance_provider_id     TEXT,
      requires_preauthorization INTEGER NOT NULL DEFAULT 0,
      minimum_purchase_amount   REAL,
      maximum_purchase_amount   REAL,
      status                    TEXT NOT NULL DEFAULT 'active',
      is_active                 INTEGER NOT NULL DEFAULT 1,
      copay_amount              REAL,
      copay_percentage          REAL,
      is_deleted                INTEGER NOT NULL DEFAULT 0,
      sync_status               TEXT NOT NULL DEFAULT 'synced',
      sync_version              INTEGER NOT NULL DEFAULT 1,
      synced_at                 TEXT,
      updated_at                TEXT NOT NULL,
      created_at                TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS customers (
      id                      TEXT PRIMARY KEY,
      organization_id         TEXT NOT NULL,
      customer_type           TEXT NOT NULL DEFAULT 'walk_in',
      first_name              TEXT,
      last_name               TEXT,
      phone                   TEXT,
      email                   TEXT,
      date_of_birth           TEXT,
      loyalty_points          INTEGER NOT NULL DEFAULT 0,
      loyalty_tier            TEXT NOT NULL DEFAULT 'bronze',
      insurance_provider_id   TEXT,
      insurance_member_id     TEXT,
      preferred_contract_id   TEXT,
      is_active               INTEGER NOT NULL DEFAULT 1,
      is_deleted              INTEGER NOT NULL DEFAULT 0,
      sync_status             TEXT NOT NULL DEFAULT 'synced',
      sync_version            INTEGER NOT NULL DEFAULT 1,
      synced_at               TEXT,
      updated_at              TEXT NOT NULL,
      created_at              TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS branch_inventory (
      id                TEXT NOT NULL PRIMARY KEY,
      branch_id         TEXT NOT NULL DEFAULT '',
      drug_id           TEXT NOT NULL DEFAULT '',
      quantity          INTEGER NOT NULL DEFAULT 0,
      reserved_quantity INTEGER NOT NULL DEFAULT 0,
      location          TEXT,
      selling_price     REAL,
      sync_status       TEXT NOT NULL DEFAULT 'synced',
      sync_version      INTEGER NOT NULL DEFAULT 1,
      synced_at         TEXT,
      updated_at        TEXT NOT NULL DEFAULT '',
      created_at        TEXT NOT NULL DEFAULT ''
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS drug_batches (
      id                  TEXT PRIMARY KEY,
      branch_id           TEXT NOT NULL,
      drug_id             TEXT NOT NULL,
      batch_number        TEXT NOT NULL,
      quantity            INTEGER NOT NULL,
      remaining_quantity  INTEGER NOT NULL,
      manufacturing_date  TEXT,
      expiry_date         TEXT NOT NULL,
      cost_price          REAL,
      selling_price       REAL,
      supplier            TEXT,
      purchase_order_id   TEXT,
      sync_status         TEXT NOT NULL DEFAULT 'synced',
      sync_version        INTEGER NOT NULL DEFAULT 1,
      synced_at           TEXT,
      updated_at          TEXT NOT NULL,
      created_at          TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS sales (
      id                            TEXT PRIMARY KEY,
      organization_id               TEXT NOT NULL,
      branch_id                     TEXT NOT NULL,
      sale_number                   TEXT NOT NULL UNIQUE,
      customer_id                   TEXT,
      customer_name                 TEXT,
      subtotal                      REAL NOT NULL,
      discount_amount               REAL NOT NULL DEFAULT 0,
      tax_amount                    REAL NOT NULL DEFAULT 0,
      total_amount                  REAL NOT NULL,
      price_contract_id             TEXT,
      contract_name                 TEXT,
      contract_discount_percentage  REAL,
      payment_method                TEXT NOT NULL DEFAULT 'cash',
      payment_status                TEXT NOT NULL DEFAULT 'completed',
      amount_paid                   REAL,
      change_amount                 REAL NOT NULL DEFAULT 0,
      payment_reference             TEXT,
      prescription_id               TEXT,
      prescription_number           TEXT,
      prescriber_name               TEXT,
      cashier_id                    TEXT NOT NULL,
      pharmacist_id                 TEXT,
      insurance_claim_number        TEXT,
      patient_copay_amount          REAL,
      insurance_covered_amount      REAL,
      insurance_verified            INTEGER NOT NULL DEFAULT 0,
      insurance_verified_at         TEXT,
      insurance_verified_by         TEXT,
      notes                         TEXT,
      status                        TEXT NOT NULL DEFAULT 'completed',
      prescription_dispense_reversed INTEGER NOT NULL DEFAULT 0,
      cancelled_at                  TEXT,
      cancelled_by                  TEXT,
      cancellation_reason           TEXT,
      refund_amount                 REAL,
      refunded_at                   TEXT,
      receipt_printed               INTEGER NOT NULL DEFAULT 0,
      receipt_emailed               INTEGER NOT NULL DEFAULT 0,
      items_json                    TEXT DEFAULT '[]',
      items_count                   INTEGER NOT NULL DEFAULT 0,
      sync_status                   TEXT NOT NULL DEFAULT 'pending',
      sync_version                  INTEGER NOT NULL DEFAULT 1,
      synced_at                     TEXT,
      updated_at                    TEXT NOT NULL,
      created_at                    TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id                    TEXT PRIMARY KEY,
      organization_id       TEXT NOT NULL,
      branch_id             TEXT NOT NULL,
      po_number             TEXT NOT NULL,
      supplier_id           TEXT NOT NULL,
      subtotal              REAL NOT NULL DEFAULT 0,
      tax_amount            REAL NOT NULL DEFAULT 0,
      shipping_cost         REAL NOT NULL DEFAULT 0,
      total_amount          REAL NOT NULL DEFAULT 0,
      status                TEXT NOT NULL DEFAULT 'draft',
      ordered_by            TEXT NOT NULL,
      approved_by           TEXT,
      approved_at           TEXT,
      expected_delivery_date TEXT,
      received_date         TEXT,
      notes                 TEXT,
      items_json            TEXT NOT NULL DEFAULT '[]',
      sync_status           TEXT NOT NULL DEFAULT 'pending',
      sync_version          INTEGER NOT NULL DEFAULT 1,
      synced_at             TEXT,
      updated_at            TEXT NOT NULL,
      created_at            TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS sync_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  await db.execute("PRAGMA user_version = 1");
}

async function migrate_v2(db: Database): Promise<void> {
  const addColumn = async (col: string) => {
    try { await db.execute(`ALTER TABLE sales ADD COLUMN ${col}`); }
    catch { }
  };
  await addColumn("discount_amount               REAL NOT NULL DEFAULT 0");
  await addColumn("prescription_number           TEXT");
  await addColumn("prescriber_name               TEXT");
  await addColumn("receipt_printed               INTEGER NOT NULL DEFAULT 0");
  await addColumn("receipt_emailed               INTEGER NOT NULL DEFAULT 0");
  await db.execute("PRAGMA user_version = 2");
}

async function migrate_v3(db: Database): Promise<void> {
  const addColumn = async (col: string) => {
    try { await db.execute(`ALTER TABLE sales ADD COLUMN ${col}`); }
    catch { }
  };
  await addColumn("discount_amount               REAL NOT NULL DEFAULT 0");
  await addColumn("prescription_number           TEXT");
  await addColumn("prescriber_name               TEXT");
  await addColumn("receipt_printed               INTEGER NOT NULL DEFAULT 0");
  await addColumn("receipt_emailed               INTEGER NOT NULL DEFAULT 0");
  await db.execute("PRAGMA user_version = 3");
}

async function migrate_v4(db: Database): Promise<void> {
  const addCol = async (col: string) => {
    try { await db.execute(`ALTER TABLE drugs ADD COLUMN ${col}`); }
    catch { }
  };
  await addCol("controlled_substance_schedule TEXT");
  await addCol("ndc_code                      TEXT");
  await addCol("markup_percentage             REAL");
  await addCol("max_stock_level               INTEGER");
  await addCol("contraindications             TEXT");
  await db.execute("PRAGMA user_version = 4");
}

async function migrate_v5(db: Database): Promise<void> {
  try {
    await db.execute("ALTER TABLE sync_queue ADD COLUMN conflict_json TEXT");
  } catch { }
  await db.execute("PRAGMA user_version = 5");
}

async function migrate_v6(db: Database): Promise<void> {
  await ensureBranchInventorySchema(db);
  await db.execute("PRAGMA user_version = 6");
}

async function migrate_v7(db: Database): Promise<void> {
  await ensureBranchInventorySchema(db);
  await db.execute(`
    DELETE FROM branch_inventory
    WHERE id LIKE '%:%'
      AND quantity = 0
      AND reserved_quantity = 0
      AND sync_status = 'synced'
  `);
  await db.execute("PRAGMA user_version = 7");
}

async function migrate_v8(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS offline_sales (
      id                    TEXT PRIMARY KEY,
      idempotency_key       TEXT NOT NULL UNIQUE,
      sale_data             TEXT NOT NULL,
      sale_items            TEXT NOT NULL,
      inventory_updates     TEXT NOT NULL,
      recorded_at           TEXT NOT NULL,
      sync_status           TEXT NOT NULL DEFAULT 'pending',
      retry_count           INTEGER NOT NULL DEFAULT 0,
      last_retry_at         TEXT,
      next_retry_at         TEXT,
      error_message         TEXT,
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    )
  `);
  await db.execute("PRAGMA user_version = 8");
}

async function migrate_v9(db: Database): Promise<void> {
  try {
    await db.execute("ALTER TABLE sales ADD COLUMN items_count INTEGER NOT NULL DEFAULT 0");
  } catch { }
  await db.execute("PRAGMA user_version = 9");
}

async function migrate_v10(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS prescriptions (
      id                    TEXT PRIMARY KEY,
      organization_id       TEXT NOT NULL,
      branch_id             TEXT NOT NULL DEFAULT '',
      prescription_number   TEXT NOT NULL UNIQUE,
      customer_id           TEXT NOT NULL,
      prescriber_name       TEXT NOT NULL,
      prescriber_license    TEXT NOT NULL,
      prescriber_phone      TEXT,
      prescriber_address    TEXT,
      issue_date            TEXT NOT NULL,
      expiry_date           TEXT NOT NULL,
      medications           TEXT NOT NULL, -- JSON array
      diagnosis             TEXT,
      notes                 TEXT,
      special_instructions  TEXT,
      refills_allowed       INTEGER NOT NULL DEFAULT 0,
      refills_remaining     INTEGER NOT NULL DEFAULT 0,
      last_refill_date      TEXT,
      status                TEXT NOT NULL DEFAULT 'active',
      verified_by           TEXT,
      verified_at           TEXT,
      created_offline_at    TEXT,
      sync_status           TEXT NOT NULL DEFAULT 'synced',
      sync_version          INTEGER NOT NULL DEFAULT 1,
      synced_at             TEXT,
      updated_at            TEXT NOT NULL,
      created_at            TEXT NOT NULL
    )
  `);
  await db.execute("PRAGMA user_version = 10");
}

async function migrate_v11(db: Database): Promise<void> {
  const addCol = async (col: string) => {
    try { await db.execute(`ALTER TABLE price_contracts ADD COLUMN ${col}`); }
    catch { }
  };
  await addCol("requires_verification     INTEGER NOT NULL DEFAULT 0");
  await addCol("requires_approval         INTEGER NOT NULL DEFAULT 0");
  await addCol("daily_usage_limit         INTEGER");
  await addCol("per_customer_usage_limit  INTEGER");
  await addCol("insurance_provider_id     TEXT");
  await addCol("requires_preauthorization INTEGER NOT NULL DEFAULT 0");
  await addCol("minimum_purchase_amount   REAL");
  await addCol("maximum_purchase_amount   REAL");
  await db.execute("PRAGMA user_version = 11");
}

async function migrate_v12(db: Database): Promise<void> {
  if (await tableExists(db, "sync_queue")) {
    const addQueueColumn = async (column: string) => {
      try { await db.execute(`ALTER TABLE sync_queue ADD COLUMN ${column}`); }
      catch { }
    };

    await addQueueColumn("operation_id TEXT");
    await addQueueColumn("next_attempt_at TEXT");

    // Existing queue rows predate operation-level idempotency. Give every row a
    // stable UUID-shaped identifier so retries after this migration are safe.
    try {
      await db.execute(`
        UPDATE sync_queue
        SET operation_id =
          lower(hex(randomblob(4))) || '-' ||
          lower(hex(randomblob(2))) || '-' ||
          lower(hex(randomblob(2))) || '-' ||
          lower(hex(randomblob(2))) || '-' ||
          lower(hex(randomblob(6)))
        WHERE operation_id IS NULL OR operation_id = ''
      `);
      await db.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_sync_queue_operation_id ON sync_queue(operation_id)"
      );
      await db.execute(
        "CREATE INDEX IF NOT EXISTS idx_sync_queue_next_attempt ON sync_queue(next_attempt_at)"
      );
    } catch { }
  }
  await db.execute("PRAGMA user_version = 12");
}

async function migrate_v13(db: Database): Promise<void> {
  try {
    await db.execute("ALTER TABLE prescriptions ADD COLUMN branch_id TEXT NOT NULL DEFAULT ''");
  } catch {
    // column already exists
  }
  await db.execute("PRAGMA user_version = 13");
}

async function migrate_v14(db: Database): Promise<void> {
  try {
    await db.execute("ALTER TABLE prescriptions ADD COLUMN created_offline_at TEXT");
  } catch {
    // column already exists
  }
  await db.execute("PRAGMA user_version = 14");
}

/// Migration v15: convert branch_inventory to a cr-sqlite CRR table.
/// cr-sqlite v0.16+ requires every NOT NULL non-PK column to have a DEFAULT.
/// Recreate the table with missing defaults, then run crsql_as_crr().
export async function migrate_v15(db: Database): Promise<void> {
  // Wrapped in a transaction — see v16/v17/v22 for the same pattern. Without
  // this, a crash between DROP TABLE branch_inventory and the subsequent
  // RENAME left a device with neither table, and every future launch would
  // fail this same migration again (the retry's INSERT ... FROM
  // branch_inventory fails because the source table no longer exists),
  // permanently bricking that device with no repair path but deleting the
  // local DB. See docs/reviews/2026-08-11-offline-first-architecture-review.md.
  await db.execute("BEGIN IMMEDIATE");
  try {
    // Recreate branch_inventory with DEFAULTs on all NOT NULL non-PK columns.
    // sentinel defaults: zero-text for FK, 0 for numeric
    // NOTE: cr-sqlite v0.16+ does NOT support additional UNIQUE constraints on CRR tables.
    // The UNIQUE(branch_id, drug_id) was removed — deduplication is handled at the
    // application level (server-side CrrSyncService validates FK/ranges).
    await db.execute(`
      CREATE TABLE IF NOT EXISTS branch_inventory_crr (
        id                TEXT NOT NULL PRIMARY KEY,
        branch_id         TEXT NOT NULL DEFAULT '',
        drug_id           TEXT NOT NULL DEFAULT '',
        quantity          INTEGER NOT NULL DEFAULT 0,
        reserved_quantity INTEGER NOT NULL DEFAULT 0,
        location          TEXT,
        selling_price     REAL,
        sync_status       TEXT NOT NULL DEFAULT 'synced',
        sync_version      INTEGER NOT NULL DEFAULT 1,
        synced_at         TEXT,
        updated_at        TEXT NOT NULL DEFAULT '',
        created_at        TEXT NOT NULL DEFAULT ''
      )
    `);
    // Deduplicate by (branch_id, drug_id) — keep the row with the latest updated_at
    await db.execute(`
      INSERT INTO branch_inventory_crr
      SELECT id, branch_id, drug_id, quantity, reserved_quantity,
             location, selling_price, sync_status, sync_version, synced_at,
             updated_at, created_at
      FROM (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY branch_id, drug_id ORDER BY updated_at DESC
        ) AS rn
        FROM branch_inventory
      )
      WHERE rn = 1
    `);
    await db.execute("DROP TABLE branch_inventory");
    await db.execute("ALTER TABLE branch_inventory_crr RENAME TO branch_inventory");

    await db.execute("PRAGMA user_version = 15");
    await db.execute("COMMIT");
  } catch (e) {
    try { await db.execute("ROLLBACK"); } catch { /* best effort */ }
    throw e;
  }
}

/// Migration v16: convert drug_batches, customers, prescriptions, purchase_orders, sales
/// to cr-sqlite CRR tables. Recreates each table with DEFAULTs on all NOT NULL columns,
/// removes UNIQUE constraints from sale_number and prescription_number.
export async function migrate_v16(db: Database): Promise<void> {
  await db.execute("BEGIN IMMEDIATE");
  try {
  // Helper: recreate a table with new DDL and copy every row.
  async function recreateTable(
    oldName: string,
    newName: string,
    ddl: string,
    selectCols: string,
  ): Promise<void> {
    await db.execute(`DROP TABLE IF EXISTS ${newName}`);
    await db.execute(ddl);
    const exists = await tableExists(db, oldName);
    if (exists) {
      await db.execute(`
        INSERT INTO ${newName} (${selectCols})
        SELECT ${selectCols} FROM ${oldName}
      `);
      await db.execute(`DROP TABLE ${oldName}`);
    }
    await db.execute(`ALTER TABLE ${newName} RENAME TO ${oldName}`);
  }

  interface BusinessKeyRow {
    id: string;
    scope_value: string;
    business_key: string;
    created_at: string;
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS crr_renumber_audit (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id          TEXT NOT NULL UNIQUE,
      table_name        TEXT NOT NULL,
      winner_id         TEXT NOT NULL,
      loser_id          TEXT NOT NULL,
      business_key_col  TEXT NOT NULL,
      old_business_key  TEXT NOT NULL,
      new_business_key  TEXT NOT NULL,
      renumbered_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      uploaded_at       TEXT
    )
  `);

  /**
   * Preserve all document/transaction rows while removing a business-key UNIQUE
   * constraint. The earliest-created row keeps the original key; later rows are
   * assigned the same -B ... -Z suffixes as the server keep_both_renumber path.
   */
  async function copyKeepingBoth(
    oldName: string,
    newName: string,
    ddl: string,
    selectCols: string,
    scopeColumn: string,
    businessKeyColumn: string,
  ): Promise<void> {
    await db.execute(`DROP TABLE IF EXISTS ${newName}`);
    await db.execute(ddl);

    const rows = await db.select<BusinessKeyRow[]>(`
      SELECT id,
             ${scopeColumn} AS scope_value,
             ${businessKeyColumn} AS business_key,
             created_at
      FROM ${oldName}
      ORDER BY ${scopeColumn}, ${businessKeyColumn}, created_at, id
    `);

    const usedByScope = new Map<string, Set<string>>();
    for (const row of rows) {
      const used = usedByScope.get(row.scope_value) ?? new Set<string>();
      used.add(row.business_key);
      usedByScope.set(row.scope_value, used);
    }

    const winnerByCollision = new Map<string, string>();
    for (const row of rows) {
      const collisionKey = JSON.stringify([row.scope_value, row.business_key]);
      const winnerId = winnerByCollision.get(collisionKey);
      if (winnerId === undefined) {
        winnerByCollision.set(collisionKey, row.id);
        continue;
      }

      const used = usedByScope.get(row.scope_value)!;
      let newBusinessKey: string | null = null;
      for (const suffix of "BCDEFGHIJKLMNOPQRSTUVWXYZ") {
        const baseBusinessKey = /-[A-Z]$/.test(row.business_key)
          ? row.business_key.slice(0, -2)
          : row.business_key;
        const candidate = `${baseBusinessKey}-${suffix}`;
        if (!used.has(candidate)) {
          newBusinessKey = candidate;
          used.add(candidate);
          break;
        }
      }
      if (newBusinessKey === null) {
        throw new Error(
          `Cannot preserve ${oldName} row ${row.id}: no keep_both_renumber suffix remains for ${row.business_key}`
        );
      }

      await db.execute(
        `UPDATE ${oldName} SET ${businessKeyColumn} = $1 WHERE id = $2`,
        [newBusinessKey, row.id],
      );
      await db.execute(
        `INSERT INTO crr_renumber_audit
           (event_id, table_name, winner_id, loser_id, business_key_col,
            old_business_key, new_business_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT(event_id) DO NOTHING`,
        [`${oldName}:${row.id}:${row.business_key}:${newBusinessKey}`,
         oldName, winnerId, row.id, businessKeyColumn,
         row.business_key, newBusinessKey],
      );
    }

    await db.execute(`
      INSERT INTO ${newName} (${selectCols})
      SELECT ${selectCols} FROM ${oldName}
    `);
    await db.execute(`DROP TABLE ${oldName}`);
    await db.execute(`ALTER TABLE ${newName} RENAME TO ${oldName}`);
  }

  // ── drug_batches ──────────────────────────────────────────────────
  // Add DEFAULTs, no UNIQUE to remove
  await recreateTable(
    "drug_batches", "drug_batches_crr",
    `CREATE TABLE IF NOT EXISTS drug_batches_crr (
      id                  TEXT NOT NULL PRIMARY KEY,
      branch_id           TEXT NOT NULL DEFAULT '',
      drug_id             TEXT NOT NULL DEFAULT '',
      batch_number        TEXT NOT NULL DEFAULT '',
      quantity            INTEGER NOT NULL DEFAULT 0,
      remaining_quantity  INTEGER NOT NULL DEFAULT 0,
      manufacturing_date  TEXT,
      expiry_date         TEXT NOT NULL DEFAULT '',
      cost_price          REAL,
      selling_price       REAL,
      supplier            TEXT,
      purchase_order_id   TEXT,
      sync_status         TEXT NOT NULL DEFAULT 'synced',
      sync_version        INTEGER NOT NULL DEFAULT 1,
      synced_at           TEXT,
      updated_at          TEXT NOT NULL DEFAULT '',
      created_at          TEXT NOT NULL DEFAULT ''
    )`,
    `id, branch_id, drug_id, batch_number, quantity, remaining_quantity,
     manufacturing_date, expiry_date, cost_price, selling_price, supplier,
     purchase_order_id, sync_status, sync_version, synced_at, updated_at, created_at`,
  );

  // ── customers ─────────────────────────────────────────────────────
  // Add DEFAULTs, no UNIQUE to remove
  await recreateTable(
    "customers", "customers_crr",
    `CREATE TABLE IF NOT EXISTS customers_crr (
      id                      TEXT NOT NULL PRIMARY KEY,
      organization_id         TEXT NOT NULL DEFAULT '',
      customer_type           TEXT NOT NULL DEFAULT 'walk_in',
      first_name              TEXT,
      last_name               TEXT,
      phone                   TEXT,
      email                   TEXT,
      date_of_birth           TEXT,
      loyalty_points          INTEGER NOT NULL DEFAULT 0,
      loyalty_tier            TEXT NOT NULL DEFAULT 'bronze',
      insurance_provider_id   TEXT,
      insurance_member_id     TEXT,
      preferred_contract_id   TEXT,
      is_active               INTEGER NOT NULL DEFAULT 1,
      is_deleted              INTEGER NOT NULL DEFAULT 0,
      sync_status             TEXT NOT NULL DEFAULT 'synced',
      sync_version            INTEGER NOT NULL DEFAULT 1,
      synced_at               TEXT,
      updated_at              TEXT NOT NULL DEFAULT '',
      created_at              TEXT NOT NULL DEFAULT ''
    )`,
    `id, organization_id, customer_type, first_name, last_name, phone, email,
     date_of_birth, loyalty_points, loyalty_tier, insurance_provider_id,
     insurance_member_id, preferred_contract_id, is_active, is_deleted,
     sync_status, sync_version, synced_at, updated_at, created_at`,
  );

  // ── prescriptions ─────────────────────────────────────────────────
  // Remove UNIQUE on prescription_number, add DEFAULTs
  const prescCols = `id, organization_id, branch_id, prescription_number, customer_id,
    prescriber_name, prescriber_license, prescriber_phone, prescriber_address,
    issue_date, expiry_date, medications, diagnosis, notes, special_instructions,
    refills_allowed, refills_remaining, last_refill_date, status, verified_by,
    verified_at, sync_status, sync_version, synced_at, updated_at, created_at`;

  await copyKeepingBoth(
    "prescriptions", "prescriptions_crr",
    `CREATE TABLE IF NOT EXISTS prescriptions_crr (
    id                    TEXT NOT NULL PRIMARY KEY,
    organization_id       TEXT NOT NULL DEFAULT '',
    branch_id             TEXT NOT NULL DEFAULT '',
    prescription_number   TEXT NOT NULL DEFAULT '',
    customer_id           TEXT NOT NULL DEFAULT '',
    prescriber_name       TEXT NOT NULL DEFAULT '',
    prescriber_license    TEXT NOT NULL DEFAULT '',
    prescriber_phone      TEXT,
    prescriber_address    TEXT,
    issue_date            TEXT NOT NULL DEFAULT '',
    expiry_date           TEXT NOT NULL DEFAULT '',
    medications           TEXT NOT NULL DEFAULT '[]',
    diagnosis             TEXT,
    notes                 TEXT,
    special_instructions  TEXT,
    refills_allowed       INTEGER NOT NULL DEFAULT 0,
    refills_remaining     INTEGER NOT NULL DEFAULT 0,
    last_refill_date      TEXT,
    status                TEXT NOT NULL DEFAULT 'active',
    verified_by           TEXT,
    verified_at           TEXT,
    sync_status           TEXT NOT NULL DEFAULT 'synced',
    sync_version          INTEGER NOT NULL DEFAULT 1,
    synced_at             TEXT,
    updated_at            TEXT NOT NULL DEFAULT '',
    created_at            TEXT NOT NULL DEFAULT ''
    )`,
    prescCols,
    "organization_id",
    "prescription_number",
  );

  // ── purchase_orders ───────────────────────────────────────────────
  // Add DEFAULTs, no UNIQUE to remove (client-side)
  await recreateTable(
    "purchase_orders", "purchase_orders_crr",
    `CREATE TABLE IF NOT EXISTS purchase_orders_crr (
      id                    TEXT NOT NULL PRIMARY KEY,
      organization_id       TEXT NOT NULL DEFAULT '',
      branch_id             TEXT NOT NULL DEFAULT '',
      po_number             TEXT NOT NULL DEFAULT '',
      supplier_id           TEXT NOT NULL DEFAULT '',
      subtotal              REAL NOT NULL DEFAULT 0,
      tax_amount            REAL NOT NULL DEFAULT 0,
      shipping_cost         REAL NOT NULL DEFAULT 0,
      total_amount          REAL NOT NULL DEFAULT 0,
      status                TEXT NOT NULL DEFAULT 'draft',
      ordered_by            TEXT NOT NULL DEFAULT '',
      approved_by           TEXT,
      approved_at           TEXT,
      expected_delivery_date TEXT,
      received_date         TEXT,
      notes                 TEXT,
      items_json            TEXT NOT NULL DEFAULT '[]',
      sync_status           TEXT NOT NULL DEFAULT 'synced',
      sync_version          INTEGER NOT NULL DEFAULT 1,
      synced_at             TEXT,
      updated_at            TEXT NOT NULL DEFAULT '',
      created_at            TEXT NOT NULL DEFAULT ''
    )`,
    `id, organization_id, branch_id, po_number, supplier_id, subtotal, tax_amount,
     shipping_cost, total_amount, status, ordered_by, approved_by, approved_at,
     expected_delivery_date, received_date, notes, items_json, sync_status,
     sync_version, synced_at, updated_at, created_at`,
  );

  // ── sales ─────────────────────────────────────────────────────────
  // Remove UNIQUE on sale_number, add DEFAULTs
  // Ensure columns that v1's sales table doesn't have exist before SELECT
  const addSaleCol = async (col: string) => {
    try { await db.execute(`ALTER TABLE sales ADD COLUMN ${col}`); } catch { }
  };
  await addSaleCol("contract_type TEXT");
  await addSaleCol("split_payment_details TEXT");
  await addSaleCol("insurance_preauth_number TEXT");
  await addSaleCol("prescriber_license TEXT");
  await addSaleCol("refunded_by TEXT");
  await addSaleCol("refund_reason TEXT");
  await addSaleCol("refund_reference TEXT");
  const saleCols = `id, organization_id, branch_id, sale_number, customer_id,
    customer_name, subtotal, discount_amount, tax_amount, total_amount,
    price_contract_id, contract_name, contract_discount_percentage, contract_type,
    payment_method, payment_status, amount_paid, change_amount, payment_reference,
    split_payment_details, insurance_preauth_number, prescription_id,
    prescription_number, prescriber_name, prescriber_license, cashier_id,
    pharmacist_id, insurance_claim_number, patient_copay_amount,
    insurance_covered_amount, insurance_verified, insurance_verified_at,
    insurance_verified_by, notes, status, cancelled_at, cancelled_by,
    cancellation_reason, refund_amount, refunded_at, refunded_by, refund_reason,
    refund_reference, receipt_printed, receipt_emailed, items_json, items_count,
    sync_status, sync_version, synced_at, updated_at, created_at`;

  await copyKeepingBoth(
    "sales", "sales_crr",
    `CREATE TABLE IF NOT EXISTS sales_crr (
    id                            TEXT NOT NULL PRIMARY KEY,
    organization_id               TEXT NOT NULL DEFAULT '',
    branch_id                     TEXT NOT NULL DEFAULT '',
    sale_number                   TEXT NOT NULL DEFAULT '',
    customer_id                   TEXT,
    customer_name                 TEXT,
    subtotal                      REAL NOT NULL DEFAULT 0,
    discount_amount               REAL NOT NULL DEFAULT 0,
    tax_amount                    REAL NOT NULL DEFAULT 0,
    total_amount                  REAL NOT NULL DEFAULT 0,
    price_contract_id             TEXT,
    contract_name                 TEXT,
    contract_discount_percentage  REAL,
    contract_type                 TEXT,
    payment_method                TEXT NOT NULL DEFAULT 'cash',
    payment_status                TEXT NOT NULL DEFAULT 'completed',
    amount_paid                   REAL,
    change_amount                 REAL NOT NULL DEFAULT 0,
    payment_reference             TEXT,
    split_payment_details         TEXT,
    insurance_preauth_number      TEXT,
    prescription_id               TEXT,
    prescription_number           TEXT,
    prescriber_name               TEXT,
    prescriber_license            TEXT,
    cashier_id                    TEXT NOT NULL DEFAULT '',
    pharmacist_id                 TEXT,
    insurance_claim_number        TEXT,
    patient_copay_amount          REAL,
    insurance_covered_amount      REAL,
    insurance_verified            INTEGER NOT NULL DEFAULT 0,
    insurance_verified_at         TEXT,
    insurance_verified_by         TEXT,
    notes                         TEXT,
    status                        TEXT NOT NULL DEFAULT 'completed',
    cancelled_at                  TEXT,
    cancelled_by                  TEXT,
    cancellation_reason           TEXT,
    refund_amount                 REAL,
    refunded_at                   TEXT,
    refunded_by                   TEXT,
    refund_reason                 TEXT,
    refund_reference              TEXT,
    receipt_printed               INTEGER NOT NULL DEFAULT 0,
    receipt_emailed               INTEGER NOT NULL DEFAULT 0,
    items_json                    TEXT NOT NULL DEFAULT '[]',
    items_count                   INTEGER NOT NULL DEFAULT 0,
    sync_status                   TEXT NOT NULL DEFAULT 'synced',
    sync_version                  INTEGER NOT NULL DEFAULT 1,
    synced_at                     TEXT,
    updated_at                    TEXT NOT NULL DEFAULT '',
    created_at                    TEXT NOT NULL DEFAULT ''
    )`,
    saleCols,
    "branch_id",
    "sale_number",
  );

  // ── Convert all 5 tables to CRR ───────────────────────────────────
    await db.execute("COMMIT");
    await db.execute("PRAGMA user_version = 16");
  } catch (error) {
    try {
      await db.execute("ROLLBACK");
    } catch {
      // Preserve the original migration failure if rollback also fails.
    }
    throw error;
  }
}

/// Migration v17: convert remaining legacy-pulled reference/audit tables to CRR.
/// These are server-authored in practice, but CRR transport now carries their
/// deltas so the desktop sync loop does not need the legacy /sync/pull path.
async function migrate_v17(db: Database): Promise<void> {
  await db.execute("BEGIN IMMEDIATE");
  try {
    try {
      await db.execute("ALTER TABLE drugs ADD COLUMN image_url TEXT");
    } catch { }

    async function recreateTable(
      oldName: string,
      newName: string,
      ddl: string,
      selectCols: string,
    ): Promise<void> {
      await db.execute(ddl);
      const exists = await tableExists(db, oldName);
      if (exists) {
        await db.execute(`
          INSERT INTO ${newName} (${selectCols})
          SELECT ${selectCols} FROM ${oldName}
        `);
        await db.execute(`DROP TABLE ${oldName}`);
      }
      await db.execute(`ALTER TABLE ${newName} RENAME TO ${oldName}`);
    }

    await recreateTable(
      "drugs", "drugs_crr",
      `CREATE TABLE drugs_crr (
        id                TEXT NOT NULL PRIMARY KEY,
        organization_id   TEXT NOT NULL DEFAULT '',
        name              TEXT NOT NULL DEFAULT '',
        generic_name      TEXT,
        brand_name        TEXT,
        sku               TEXT,
        barcode           TEXT,
        category_id       TEXT,
        drug_type         TEXT NOT NULL DEFAULT 'otc',
        dosage_form       TEXT,
        strength          TEXT,
        manufacturer      TEXT,
        supplier          TEXT,
        requires_prescription INTEGER NOT NULL DEFAULT 0,
        controlled_substance_schedule TEXT,
        ndc_code          TEXT,
        unit_price        REAL NOT NULL DEFAULT 0,
        cost_price        REAL,
        markup_percentage REAL,
        tax_rate          REAL NOT NULL DEFAULT 0,
        reorder_level     INTEGER NOT NULL DEFAULT 10,
        reorder_quantity  INTEGER NOT NULL DEFAULT 50,
        max_stock_level   INTEGER,
        unit_of_measure   TEXT NOT NULL DEFAULT 'unit',
        description       TEXT,
        usage_instructions TEXT,
        side_effects      TEXT,
        contraindications TEXT,
        storage_conditions TEXT,
        image_url         TEXT,
        is_active         INTEGER NOT NULL DEFAULT 1,
        is_deleted        INTEGER NOT NULL DEFAULT 0,
        sync_status       TEXT NOT NULL DEFAULT 'synced',
        sync_version      INTEGER NOT NULL DEFAULT 1,
        synced_at         TEXT,
        updated_at        TEXT NOT NULL DEFAULT '',
        created_at        TEXT NOT NULL DEFAULT ''
      )`,
      `id, organization_id, name, generic_name, brand_name, sku, barcode,
       category_id, drug_type, dosage_form, strength, manufacturer, supplier,
       requires_prescription, controlled_substance_schedule, ndc_code,
       unit_price, cost_price, markup_percentage, tax_rate, reorder_level,
       reorder_quantity, max_stock_level, unit_of_measure, description,
       usage_instructions, side_effects, contraindications, storage_conditions,
       image_url, is_active, is_deleted, sync_status, sync_version, synced_at,
       updated_at, created_at`,
    );

    await recreateTable(
      "drug_categories", "drug_categories_crr",
      `CREATE TABLE drug_categories_crr (
        id              TEXT NOT NULL PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        name            TEXT NOT NULL DEFAULT '',
        description     TEXT,
        parent_id       TEXT,
        path            TEXT,
        level           INTEGER NOT NULL DEFAULT 0,
        is_deleted      INTEGER NOT NULL DEFAULT 0,
        sync_status     TEXT NOT NULL DEFAULT 'synced',
        sync_version    INTEGER NOT NULL DEFAULT 1,
        synced_at       TEXT,
        updated_at      TEXT NOT NULL DEFAULT '',
        created_at      TEXT NOT NULL DEFAULT ''
      )`,
      `id, organization_id, name, description, parent_id, path, level,
       is_deleted, sync_status, sync_version, synced_at, updated_at, created_at`,
    );

    await recreateTable(
      "price_contracts", "price_contracts_crr",
      `CREATE TABLE price_contracts_crr (
        id                        TEXT NOT NULL PRIMARY KEY,
        organization_id           TEXT NOT NULL DEFAULT '',
        contract_code             TEXT NOT NULL DEFAULT '',
        contract_name             TEXT NOT NULL DEFAULT '',
        contract_type             TEXT NOT NULL DEFAULT 'standard',
        is_default_contract       INTEGER NOT NULL DEFAULT 0,
        discount_type             TEXT NOT NULL DEFAULT 'percentage',
        discount_percentage       REAL NOT NULL DEFAULT 0,
        applies_to_prescription_only INTEGER NOT NULL DEFAULT 0,
        applies_to_otc            INTEGER NOT NULL DEFAULT 1,
        applies_to_all_branches   INTEGER NOT NULL DEFAULT 1,
        applicable_branch_ids     TEXT NOT NULL DEFAULT '[]',
        effective_from            TEXT NOT NULL DEFAULT '',
        effective_to              TEXT,
        requires_verification     INTEGER NOT NULL DEFAULT 0,
        requires_approval         INTEGER NOT NULL DEFAULT 0,
        daily_usage_limit         INTEGER,
        per_customer_usage_limit  INTEGER,
        insurance_provider_id     TEXT,
        requires_preauthorization INTEGER NOT NULL DEFAULT 0,
        minimum_purchase_amount   REAL,
        maximum_purchase_amount   REAL,
        status                    TEXT NOT NULL DEFAULT 'active',
        is_active                 INTEGER NOT NULL DEFAULT 1,
        copay_amount              REAL,
        copay_percentage          REAL,
        is_deleted                INTEGER NOT NULL DEFAULT 0,
        sync_status               TEXT NOT NULL DEFAULT 'synced',
        sync_version              INTEGER NOT NULL DEFAULT 1,
        synced_at                 TEXT,
        updated_at                TEXT NOT NULL DEFAULT '',
        created_at                TEXT NOT NULL DEFAULT ''
      )`,
      `id, organization_id, contract_code, contract_name, contract_type,
       is_default_contract, discount_type, discount_percentage,
       applies_to_prescription_only, applies_to_otc, applies_to_all_branches,
       applicable_branch_ids, effective_from, effective_to,
       requires_verification, requires_approval, daily_usage_limit,
       per_customer_usage_limit, insurance_provider_id,
       requires_preauthorization, minimum_purchase_amount,
       maximum_purchase_amount, status, is_active, copay_amount,
       copay_percentage, is_deleted, sync_status, sync_version, synced_at,
       updated_at, created_at`,
    );

    await recreateTable(
      "audit_logs", "audit_logs_crr",
      `CREATE TABLE audit_logs_crr (
        id                TEXT NOT NULL PRIMARY KEY,
        organization_id   TEXT NOT NULL DEFAULT '',
        user_id           TEXT,
        user_full_name    TEXT,
        action            TEXT NOT NULL DEFAULT '',
        entity_type       TEXT,
        entity_id         TEXT,
        changes           TEXT,
        ip_address        TEXT,
        user_agent        TEXT,
        context_metadata  TEXT,
        created_at        TEXT NOT NULL DEFAULT '',
        updated_at        TEXT NOT NULL DEFAULT '',
        sync_status       TEXT NOT NULL DEFAULT 'synced',
        sync_version      INTEGER NOT NULL DEFAULT 1,
        last_synced_at    TEXT,
        sync_hash         TEXT
      )`,
      `id, organization_id, user_id, user_full_name, action, entity_type,
       entity_id, changes, ip_address, user_agent, context_metadata, created_at,
       updated_at, sync_status, sync_version, last_synced_at, sync_hash`,
    );

    for (const table of ["drugs", "drug_categories", "price_contracts", "audit_logs"]) {
      try {
        await db.execute_batch(`SELECT crsql_as_crr('${table}')`);
        await db.execute(
          "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
          [`crr_enabled_${table}`, "1"]
        );
      } catch (e) {
        console.warn(`[localDb] crsql_as_crr for ${table} not available:`, e);
        await db.execute(
          "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
          [`crr_enabled_${table}`, "0"]
        );
      }
    }

    await db.execute("COMMIT");
    await db.execute("PRAGMA user_version = 17");
  } catch (error) {
    try {
      await db.execute("ROLLBACK");
    } catch {}
    throw error;
  }
}

async function migrate_v18(db: Database): Promise<void> {
  // v1.2.38 and older decoded pulled CRR BLOB fields into Uint8Array values,
  // but the Tauri SQLite bridge stored those arrays as JSON text. Affected
  // devices may have advanced this cursor without actually merging remote rows.
  // Reset only the pull cursor; the independent push cursor remains unchanged.
  await db.execute(
    "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
    ["crr_pull_db_version", "0"],
  );
  await db.execute("PRAGMA user_version = 18");
}

export async function migrate_v19(db: Database): Promise<void> {
  // Sales are commands with inventory, batch, prescription, and ledger side
  // effects. They must use the receipt-backed protocol-v2 queue, never the
  // generic CRR row merge path.
  await db.execute(
    "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
    ["crr_enabled_sales", "0"],
  );
  await db.execute("PRAGMA user_version = 19");
}

export async function migrate_v20(db: Database): Promise<void> {
  try {
    await db.execute(
      "ALTER TABLE offline_sales ADD COLUMN crr_start_db_version INTEGER NOT NULL DEFAULT 0",
    );
  } catch {
    // The column can already exist after an interrupted migration retry.
  }
  await ensureSuppressedCrrChangesSchema(db);
  await db.execute("PRAGMA user_version = 20");
}

/// Migration v21: version-forwarding stub — the comprehensive CRR table rebuild
/// was moved to v22 to ensure it always runs even if v21 was partially applied.
async function migrate_v21(_db: Database): Promise<void> {
  await _db.execute("PRAGMA user_version = 21");
}

export async function ensureSuppressedCrrChangesSchema(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS suppressed_crr_changes (
      table_name  TEXT NOT NULL,
      db_version  INTEGER NOT NULL,
      record_id   TEXT NOT NULL,
      reason      TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (table_name, db_version, record_id)
    )
  `);
  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_suppressed_crr_version ON suppressed_crr_changes(table_name, db_version)",
  );
}
// ─────────────────────────────────────────────────────────────────────────────
// CRR TABLE SCHEMA HELPERS (used by migrate_v19)
// ─────────────────────────────────────────────────────────────────────────────

export async function tableExists(db: Database, name: string): Promise<boolean> {
  const rows = await db.select<{ name: string }[]>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=$1", [name]
  );
  return rows.length > 0;
}


/// Migration v22: unconditionally rebuild every CRR table with an explicit NOT
/// NULL primary key, remove any forbidden UNIQUE indexes, and clear tracking
/// flags so ensureCrrTablesEnabled starts fresh.
async function migrate_v22(db: Database): Promise<void> {
  await db.execute("PRAGMA foreign_keys = OFF");
  await db.execute("BEGIN IMMEDIATE");
  try {
    const CRR_TABLES = [
      "branch_inventory",
      "drug_batches",
      "customers",
      "prescriptions",
      "purchase_orders",
      "drugs",
      "drug_categories",
      "price_contracts",
      "audit_logs",
    ];
    const crrTableDefs: Array<{ table: string; ddl: string; cols: string }> = [];

    // Collect table definitions for all CRR tables that exist.
    // Each definition uses TEXT NOT NULL PRIMARY KEY and DEFAULTs on all NOT
    // NULL non-PK columns, with no UNIQUE constraints.
    // NOTE: we do NOT pre-drop unique indexes — inline UNIQUE constraints
    // create auto-indexes that cannot be dropped independently. The table
    // rebuild naturally drops them since the new DDL omits UNIQUE.
    for (const table of CRR_TABLES) {
      if (!(await tableExists(db, table))) continue;

      // Build the corrected DDL and column list from a map so we don't repeat
      // the long literal blocks for every table.
      const defs: Record<string, { ddl: string; cols: string }> = {
        branch_inventory: {
          ddl: `CREATE TABLE branch_inventory_v22 (
            id                TEXT NOT NULL PRIMARY KEY,
            branch_id         TEXT NOT NULL DEFAULT '',
            drug_id           TEXT NOT NULL DEFAULT '',
            quantity          INTEGER NOT NULL DEFAULT 0,
            reserved_quantity INTEGER NOT NULL DEFAULT 0,
            sellable_quantity INTEGER NOT NULL DEFAULT 0,
            location          TEXT,
            selling_price     REAL,
            sync_status       TEXT NOT NULL DEFAULT 'synced',
            sync_version      INTEGER NOT NULL DEFAULT 1,
            synced_at         TEXT,
            updated_at        TEXT NOT NULL DEFAULT '',
            created_at        TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, branch_id, drug_id, quantity, reserved_quantity, sellable_quantity, location,
            selling_price, sync_status, sync_version, synced_at, updated_at, created_at`,
        },
        drug_batches: {
          ddl: `CREATE TABLE drug_batches_v22 (
            id                  TEXT NOT NULL PRIMARY KEY,
            branch_id           TEXT NOT NULL DEFAULT '',
            drug_id             TEXT NOT NULL DEFAULT '',
            batch_number        TEXT NOT NULL DEFAULT '',
            quantity            INTEGER NOT NULL DEFAULT 0,
            remaining_quantity  INTEGER NOT NULL DEFAULT 0,
            manufacturing_date  TEXT,
            expiry_date         TEXT NOT NULL DEFAULT '',
            cost_price          REAL,
            selling_price       REAL,
            supplier            TEXT,
            purchase_order_id   TEXT,
            sync_status         TEXT NOT NULL DEFAULT 'synced',
            sync_version        INTEGER NOT NULL DEFAULT 1,
            synced_at           TEXT,
            updated_at          TEXT NOT NULL DEFAULT '',
            created_at          TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, branch_id, drug_id, batch_number, quantity, remaining_quantity,
            manufacturing_date, expiry_date, cost_price, selling_price, supplier,
            purchase_order_id, sync_status, sync_version, synced_at, updated_at, created_at`,
        },
        customers: {
          ddl: `CREATE TABLE customers_v22 (
            id                      TEXT NOT NULL PRIMARY KEY,
            organization_id         TEXT NOT NULL DEFAULT '',
            customer_type           TEXT NOT NULL DEFAULT 'walk_in',
            first_name              TEXT,
            last_name               TEXT,
            phone                   TEXT,
            email                   TEXT,
            date_of_birth           TEXT,
            address                 TEXT,
            allergies               TEXT,
            chronic_conditions      TEXT,
            preferred_contact_method TEXT,
            marketing_consent       INTEGER NOT NULL DEFAULT 0,
            insurance_card_image_url TEXT,
            loyalty_points          INTEGER NOT NULL DEFAULT 0,
            loyalty_tier            TEXT NOT NULL DEFAULT 'bronze',
            insurance_provider_id   TEXT,
            insurance_member_id     TEXT,
            preferred_contract_id   TEXT,
            is_active               INTEGER NOT NULL DEFAULT 1,
            is_deleted              INTEGER NOT NULL DEFAULT 0,
            sync_status             TEXT NOT NULL DEFAULT 'synced',
            sync_version            INTEGER NOT NULL DEFAULT 1,
            synced_at               TEXT,
            updated_at              TEXT NOT NULL DEFAULT '',
            created_at              TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, organization_id, customer_type, first_name, last_name, phone, email,
            date_of_birth, address, allergies, chronic_conditions,
            preferred_contact_method, marketing_consent, insurance_card_image_url,
            loyalty_points, loyalty_tier, insurance_provider_id,
            insurance_member_id, preferred_contract_id, is_active, is_deleted,
            sync_status, sync_version, synced_at, updated_at, created_at`,
        },
        prescriptions: {
          ddl: `CREATE TABLE prescriptions_v22 (
            id                    TEXT NOT NULL PRIMARY KEY,
            organization_id       TEXT NOT NULL DEFAULT '',
            branch_id             TEXT NOT NULL DEFAULT '',
            prescription_number   TEXT NOT NULL DEFAULT '',
            customer_id           TEXT NOT NULL DEFAULT '',
            prescriber_name       TEXT NOT NULL DEFAULT '',
            prescriber_license    TEXT NOT NULL DEFAULT '',
            prescriber_phone      TEXT,
            prescriber_address    TEXT,
            issue_date            TEXT NOT NULL DEFAULT '',
            expiry_date           TEXT,
            diagnosis             TEXT,
            notes                 TEXT,
            special_instructions  TEXT,
            medications           TEXT NOT NULL DEFAULT '[]',
            refills_allowed       INTEGER NOT NULL DEFAULT 0,
            refills_remaining     INTEGER NOT NULL DEFAULT 0,
            last_refill_date      TEXT,
            status                TEXT NOT NULL DEFAULT 'active',
            verified_by           TEXT,
            verified_at           TEXT,
            created_offline_at    TEXT,
            is_deleted            INTEGER NOT NULL DEFAULT 0,
            sync_status           TEXT NOT NULL DEFAULT 'synced',
            sync_version          INTEGER NOT NULL DEFAULT 1,
            synced_at             TEXT,
            updated_at            TEXT NOT NULL DEFAULT '',
            created_at            TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, organization_id, branch_id, prescription_number, customer_id,
            prescriber_name, prescriber_license, prescriber_phone, prescriber_address,
            issue_date, expiry_date, diagnosis, notes, special_instructions, medications, refills_allowed,
            refills_remaining, last_refill_date, status, verified_by, verified_at, created_offline_at, is_deleted, sync_status,
            sync_version, synced_at, updated_at, created_at`,
        },
        purchase_orders: {
          ddl: `CREATE TABLE purchase_orders_v22 (
            id                    TEXT NOT NULL PRIMARY KEY,
            organization_id       TEXT NOT NULL DEFAULT '',
            branch_id             TEXT NOT NULL DEFAULT '',
            po_number             TEXT NOT NULL DEFAULT '',
            supplier_id           TEXT,
            subtotal              REAL NOT NULL DEFAULT 0,
            tax_amount            REAL NOT NULL DEFAULT 0,
            shipping_cost         REAL NOT NULL DEFAULT 0,
            total_amount          REAL NOT NULL DEFAULT 0,
            status                TEXT NOT NULL DEFAULT 'draft',
            ordered_by            TEXT NOT NULL DEFAULT '',
            approved_by           TEXT,
            approved_at           TEXT,
            expected_delivery_date TEXT,
            received_date         TEXT,
            notes                 TEXT,
            items_json            TEXT NOT NULL DEFAULT '[]',
            sync_status           TEXT NOT NULL DEFAULT 'synced',
            sync_version          INTEGER NOT NULL DEFAULT 1,
            synced_at             TEXT,
            updated_at            TEXT NOT NULL DEFAULT '',
            created_at            TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, organization_id, branch_id, po_number, supplier_id, subtotal, tax_amount,
            shipping_cost, total_amount, status, ordered_by, approved_by, approved_at,
            expected_delivery_date, received_date, notes, items_json, sync_status,
            sync_version, synced_at, updated_at, created_at`,
        },
        sales: {
          ddl: `CREATE TABLE sales_v22 (
            id                            TEXT NOT NULL PRIMARY KEY,
            organization_id               TEXT NOT NULL DEFAULT '',
            branch_id                     TEXT NOT NULL DEFAULT '',
            sale_number                   TEXT NOT NULL DEFAULT '',
            customer_id                   TEXT,
            customer_name                 TEXT,
            subtotal                      REAL NOT NULL DEFAULT 0,
            discount_amount               REAL NOT NULL DEFAULT 0,
            tax_amount                    REAL NOT NULL DEFAULT 0,
            total_amount                  REAL NOT NULL DEFAULT 0,
            price_contract_id             TEXT,
            contract_name                 TEXT,
            contract_discount_percentage  REAL,
            contract_type                 TEXT,
            payment_method                TEXT NOT NULL DEFAULT 'cash',
            payment_status                TEXT NOT NULL DEFAULT 'completed',
            amount_paid                   REAL,
            change_amount                 REAL NOT NULL DEFAULT 0,
            payment_reference             TEXT,
            split_payment_details         TEXT,
            insurance_preauth_number      TEXT,
            prescription_id               TEXT,
            prescription_number           TEXT,
            prescriber_name               TEXT,
            prescriber_license            TEXT,
            cashier_id                    TEXT NOT NULL DEFAULT '',
            pharmacist_id                 TEXT,
            insurance_claim_number        TEXT,
            patient_copay_amount          REAL,
            insurance_covered_amount      REAL,
            insurance_verified            INTEGER NOT NULL DEFAULT 0,
            insurance_verified_at         TEXT,
            insurance_verified_by         TEXT,
            notes                         TEXT,
            status                        TEXT NOT NULL DEFAULT 'completed',
            cancelled_at                  TEXT,
            cancelled_by                  TEXT,
            cancellation_reason           TEXT,
            refund_amount                 REAL,
            refunded_at                   TEXT,
            refunded_by                   TEXT,
            refund_reason                 TEXT,
            refund_reference              TEXT,
            receipt_printed               INTEGER NOT NULL DEFAULT 0,
            receipt_emailed               INTEGER NOT NULL DEFAULT 0,
            items_json                    TEXT NOT NULL DEFAULT '[]',
            items_count                   INTEGER NOT NULL DEFAULT 0,
            sync_status                   TEXT NOT NULL DEFAULT 'synced',
            sync_version                  INTEGER NOT NULL DEFAULT 1,
            synced_at                     TEXT,
            updated_at                    TEXT NOT NULL DEFAULT '',
            created_at                    TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, organization_id, branch_id, sale_number, customer_id,
            customer_name, subtotal, discount_amount, tax_amount, total_amount,
            price_contract_id, contract_name, contract_discount_percentage,
            contract_type, payment_method, payment_status, amount_paid,
            change_amount, payment_reference, split_payment_details,
            insurance_preauth_number, prescription_id, prescription_number,
            prescriber_name, prescriber_license, cashier_id, pharmacist_id,
            insurance_claim_number, patient_copay_amount, insurance_covered_amount,
            insurance_verified, insurance_verified_at, insurance_verified_by,
            notes, status, cancelled_at, cancelled_by, cancellation_reason,
            refund_amount, refunded_at, refunded_by, refund_reason,
            refund_reference, receipt_printed, receipt_emailed, items_json,
            items_count, sync_status, sync_version, synced_at, updated_at, created_at`,
        },
        drugs: {
          ddl: `CREATE TABLE drugs_v22 (
            id                TEXT NOT NULL PRIMARY KEY,
            organization_id   TEXT NOT NULL DEFAULT '',
            name              TEXT NOT NULL DEFAULT '',
            generic_name      TEXT,
            brand_name        TEXT,
            sku               TEXT,
            barcode           TEXT,
            category_id       TEXT,
            drug_type         TEXT NOT NULL DEFAULT 'otc',
            dosage_form       TEXT,
            strength          TEXT,
            manufacturer      TEXT,
            supplier          TEXT,
            requires_prescription INTEGER NOT NULL DEFAULT 0,
            controlled_substance_schedule TEXT,
            ndc_code          TEXT,
            unit_price        REAL NOT NULL DEFAULT 0,
            cost_price        REAL,
            markup_percentage REAL,
            tax_rate          REAL NOT NULL DEFAULT 0,
            reorder_level     INTEGER NOT NULL DEFAULT 10,
            reorder_quantity  INTEGER NOT NULL DEFAULT 50,
            max_stock_level   INTEGER,
            unit_of_measure   TEXT NOT NULL DEFAULT 'unit',
            description       TEXT,
            usage_instructions TEXT,
            side_effects      TEXT,
            contraindications TEXT,
            storage_conditions TEXT,
            image_url         TEXT,
            is_active         INTEGER NOT NULL DEFAULT 1,
            is_deleted        INTEGER NOT NULL DEFAULT 0,
            sync_status       TEXT NOT NULL DEFAULT 'synced',
            sync_version      INTEGER NOT NULL DEFAULT 1,
            synced_at         TEXT,
            updated_at        TEXT NOT NULL DEFAULT '',
            created_at        TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, organization_id, name, generic_name, brand_name, sku, barcode,
            category_id, drug_type, dosage_form, strength, manufacturer, supplier,
            requires_prescription, controlled_substance_schedule, ndc_code,
            unit_price, cost_price, markup_percentage, tax_rate, reorder_level,
            reorder_quantity, max_stock_level, unit_of_measure, description,
            usage_instructions, side_effects, contraindications, storage_conditions,
            image_url, is_active, is_deleted, sync_status, sync_version, synced_at,
            updated_at, created_at`,
        },
        drug_categories: {
          ddl: `CREATE TABLE drug_categories_v22 (
            id              TEXT NOT NULL PRIMARY KEY,
            organization_id TEXT NOT NULL DEFAULT '',
            name            TEXT NOT NULL DEFAULT '',
            description     TEXT,
            parent_id       TEXT,
            path            TEXT,
            level           INTEGER NOT NULL DEFAULT 0,
            is_deleted      INTEGER NOT NULL DEFAULT 0,
            sync_status     TEXT NOT NULL DEFAULT 'synced',
            sync_version    INTEGER NOT NULL DEFAULT 1,
            synced_at       TEXT,
            updated_at      TEXT NOT NULL DEFAULT '',
            created_at      TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, organization_id, name, description, parent_id, path, level,
            is_deleted, sync_status, sync_version, synced_at, updated_at, created_at`,
        },
        price_contracts: {
          ddl: `CREATE TABLE price_contracts_v22 (
            id                        TEXT NOT NULL PRIMARY KEY,
            organization_id           TEXT NOT NULL DEFAULT '',
            contract_code             TEXT NOT NULL DEFAULT '',
            contract_name             TEXT NOT NULL DEFAULT '',
            contract_type             TEXT NOT NULL DEFAULT 'standard',
            is_default_contract       INTEGER NOT NULL DEFAULT 0,
            discount_type             TEXT NOT NULL DEFAULT 'percentage',
            discount_percentage       REAL NOT NULL DEFAULT 0,
            applies_to_prescription_only INTEGER NOT NULL DEFAULT 0,
            applies_to_otc            INTEGER NOT NULL DEFAULT 1,
            applies_to_all_branches   INTEGER NOT NULL DEFAULT 1,
            applicable_branch_ids     TEXT NOT NULL DEFAULT '[]',
            effective_from            TEXT NOT NULL DEFAULT '',
            effective_to              TEXT,
            requires_verification     INTEGER NOT NULL DEFAULT 0,
            requires_approval         INTEGER NOT NULL DEFAULT 0,
            daily_usage_limit         INTEGER,
            per_customer_usage_limit  INTEGER,
            insurance_provider_id     TEXT,
            requires_preauthorization INTEGER NOT NULL DEFAULT 0,
            minimum_purchase_amount   REAL,
            maximum_purchase_amount   REAL,
            status                    TEXT NOT NULL DEFAULT 'active',
            is_active                 INTEGER NOT NULL DEFAULT 1,
            copay_amount              REAL,
            copay_percentage          REAL,
            is_deleted                INTEGER NOT NULL DEFAULT 0,
            sync_status               TEXT NOT NULL DEFAULT 'synced',
            sync_version              INTEGER NOT NULL DEFAULT 1,
            synced_at                 TEXT,
            updated_at                TEXT NOT NULL DEFAULT '',
            created_at                TEXT NOT NULL DEFAULT ''
          )`,
          cols: `id, organization_id, contract_code, contract_name, contract_type,
            is_default_contract, discount_type, discount_percentage,
            applies_to_prescription_only, applies_to_otc, applies_to_all_branches,
            applicable_branch_ids, effective_from, effective_to,
            requires_verification, requires_approval, daily_usage_limit,
            per_customer_usage_limit, insurance_provider_id,
            requires_preauthorization, minimum_purchase_amount,
            maximum_purchase_amount, status, is_active, copay_amount,
            copay_percentage, is_deleted, sync_status, sync_version, synced_at,
            updated_at, created_at`,
        },
        audit_logs: {
          ddl: `CREATE TABLE audit_logs_v22 (
            id                TEXT NOT NULL PRIMARY KEY,
            organization_id   TEXT NOT NULL DEFAULT '',
            user_id           TEXT,
            user_full_name    TEXT,
            action            TEXT NOT NULL DEFAULT '',
            entity_type       TEXT,
            entity_id         TEXT,
            changes           TEXT,
            ip_address        TEXT,
            user_agent        TEXT,
            context_metadata  TEXT,
            created_at        TEXT NOT NULL DEFAULT '',
            updated_at        TEXT NOT NULL DEFAULT '',
            sync_status       TEXT NOT NULL DEFAULT 'synced',
            sync_version      INTEGER NOT NULL DEFAULT 1,
            last_synced_at    TEXT,
            sync_hash         TEXT
          )`,
          cols: `id, organization_id, user_id, user_full_name, action, entity_type,
            entity_id, changes, ip_address, user_agent, context_metadata, created_at,
            updated_at, sync_status, sync_version, last_synced_at, sync_hash`,
        },
      };

      const def = defs[table];
      if (!def) continue;
      crrTableDefs.push({ table, ...def });
    }

    // Rebuild every collected table
    for (const { table, ddl, cols } of crrTableDefs) {
      const tmpName = `${table}_v22`;
      await db.execute(`DROP TABLE IF EXISTS ${tmpName}`);
      await db.execute(ddl);

      const existingColsInfo = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
      const existingColNames = new Set(existingColsInfo.map(c => c.name));
      const targetCols = cols.split(',').map(c => c.trim()).filter(Boolean);
      const commonCols = targetCols.filter(c => existingColNames.has(c));
      const commonColsStr = commonCols.join(', ');

      if (commonCols.length > 0) {
        await db.execute(
          `INSERT INTO ${tmpName} (${commonColsStr}) SELECT ${commonColsStr} FROM ${table}`
        );
      }
      await db.execute(`DROP TABLE ${table}`);
      await db.execute(`ALTER TABLE ${tmpName} RENAME TO ${table}`);
    }

    await db.execute("PRAGMA user_version = 22");
    await db.execute("COMMIT");
    await db.execute("PRAGMA foreign_keys = ON;");
    console.log("[localDb] Migration v22 complete — CRR tables rebuilt with NOT NULL PKs");
  } catch (error) {
    try { await db.execute("ROLLBACK"); } catch { }
    try { await db.execute("PRAGMA foreign_keys = ON;"); } catch { }
    console.error("[localDb] Migration v22 failed:", error);
    throw error;
  }
}

/// Migration v23: generalize suppressed_crr_changes beyond just sales.
/// `sale_id` was the only producer when this table was created
/// (offlineSalesManager.ts, suppressing local sale-projection writes from
/// re-reaching the server). It's now also used to suppress permanently-
/// rejected prescriptions/purchase_orders (see suppressPermanentlyRejectedCrrRow)
/// -- neither is a sale, so the old name was actively misleading. The
/// filter query (getCrrPushChangesFromDb) only ever matched on
/// (table_name, db_version), never on this column's value, so the rename
/// changes nothing about existing suppression behavior.
export async function migrate_v23(db: Database): Promise<void> {
  await ensureSuppressedCrrChangesSchema(db);
  try {
    await db.execute(
      "ALTER TABLE suppressed_crr_changes RENAME COLUMN sale_id TO record_id",
    );
  } catch {
    // Already renamed by a prior interrupted attempt at this migration.
  }
  await db.execute("PRAGMA user_version = 23");
}

async function ensureBranchInventorySchema(db: Database): Promise<void> {
  try {
    await db.execute("ALTER TABLE branch_inventory ADD COLUMN selling_price REAL");
  } catch { }
}

const KNOWN_CRR_TABLES = [
  "drugs",
  "drug_categories",
  "price_contracts",
  "audit_logs",
  "branch_inventory",
  "drug_batches",
  "customers",
  "prescriptions",
  "purchase_orders",
  "sales",
];

export async function ensureCrrMeta(db: Database): Promise<void> {
  for (const table of KNOWN_CRR_TABLES) {
    const exists = await db.select<{ name: string }[]>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=$1",
      [table]
    );
    if (exists.length === 0) continue;

    const rows = await db.select<{ key: string }[]>(
      "SELECT key FROM sync_meta WHERE key = $1",
      [`crr_enabled_${table}`]
    );
    if (rows.length === 0) {
      await db.execute(
        "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
        [`crr_enabled_${table}`, "0"]
      );
    }
  }
}

export async function ensureAuditLogSchema(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id                TEXT NOT NULL PRIMARY KEY,
      organization_id   TEXT NOT NULL,
      user_id           TEXT,
      user_full_name    TEXT,
      action            TEXT NOT NULL,
      entity_type       TEXT,
      entity_id         TEXT,
      changes           TEXT,
      ip_address        TEXT,
      user_agent        TEXT,
      context_metadata  TEXT,
      created_at        TEXT NOT NULL DEFAULT '',
      updated_at        TEXT NOT NULL DEFAULT '',
      sync_status       TEXT NOT NULL DEFAULT 'synced',
      sync_version      INTEGER NOT NULL DEFAULT 1,
      last_synced_at    TEXT,
      sync_hash         TEXT
    )
  `);
  // CREATE TABLE IF NOT EXISTS does not evolve databases created by older
  // desktop releases. Add the display-only server field idempotently so a
  // legacy pull cannot abort before advancing its cursor and reaching CRR pull.
  try {
    await db.execute("ALTER TABLE audit_logs ADD COLUMN user_full_name TEXT");
  } catch {
    // Duplicate-column is expected on every startup after the first repair.
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const key of ["message", "error", "details"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") return value;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return Object.prototype.toString.call(error);
    }
  }
  return String(error);
}

// ── Compatibility stubs for legacy components ────────────────────────────────

export interface QueuedRecord {
  id: number;
  operation_id: string;
  table_name: string;
  record_id: string;
  operation: "create" | "update" | "delete";
  sync_version: number;
  payload_json: string;
  created_offline_at: string;
  attempts: number;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  error: string | null;
  conflict_json?: string | null;
}

export interface QueuedConflict {
  table_name: string;
  record_id: string;
  conflict: any;
  local_data: Record<string, unknown>;
}

export interface QueuedFailure {
  table_name: string;
  record_id: string;
  attempts: number;
  error: string | null;
  is_blocked: boolean;
  local_data: Record<string, unknown>;
}

export function isQueuedRecordInScope(_row: any, _scope?: any): boolean {
  return true;
}

export function notifySyncQueueChanged(): void {}

function syncMetaKey(table?: string, branchId?: string): string {
  if (branchId) {
    return table ? `last_sync_at:${branchId}:${table}` : `last_sync_at:${branchId}`;
  }
  return table ? `last_sync_at:${table}` : "last_sync_at";
}

export async function getLastSyncAt(table?: string, branchId?: string): Promise<string | null> {
  const db = await getDb();
  const key = syncMetaKey(table, branchId);
  const rows = await db.select<{ value: string }[]>(
    "SELECT value FROM sync_meta WHERE key = $1",
    [key]
  );
  return rows?.[0]?.value ?? null;
}

export async function setLastSyncAt(
  timestamp: string,
  table?: string,
  branchId?: string,
): Promise<void> {
  const db = await getDb();
  const key = syncMetaKey(table, branchId);
  await db.execute(
    "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
    [key, timestamp]
  );
}

let _device_id: string | null = null;

/** Get the stable local device ID (cached after first call). */
export async function getDeviceId(): Promise<string> {
  if (_device_id) return _device_id;
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>(
    "SELECT value FROM sync_meta WHERE key = 'device_id'"
  );
  if (rows && rows.length > 0 && rows[0].value) {
    _device_id = rows[0].value;
  } else {
    _device_id = crypto.randomUUID();
    await db.execute(
      "INSERT INTO sync_meta (key, value) VALUES ('device_id', $1)",
      [_device_id]
    );
  }
  return _device_id;
}


export async function cacheSales(items: Sale[]): Promise<void> {
  if (items.length === 0) return;
  const db = await getDb();
  const now = new Date().toISOString();
  const statements: DbTransactionStatement[] = items.map((item) => {
    const incomingItems = JSON.stringify(item.items ?? []);
    return {
      sql: `INSERT INTO sales
        (id, organization_id, branch_id, sale_number, client_sale_number,
         customer_id, customer_name,
         subtotal, discount_amount, tax_amount, total_amount, price_contract_id,
         contract_name, contract_discount_percentage, payment_method, payment_status,
         amount_paid, change_amount, payment_reference, prescription_id,
         prescription_number, prescriber_name, cashier_id, pharmacist_id,
         insurance_claim_number, patient_copay_amount, insurance_covered_amount,
         insurance_verified, insurance_verified_at, insurance_verified_by,
         notes, status, receipt_printed, receipt_emailed, items_json, items_count,
         stock_effect_state, sync_status, sync_version, synced_at, updated_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
               $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27,
               $28, $29, $30, $31, $32, $33, $34, $35, $36, 'pending', $37, $38, $39, $40, $41)
       ON CONFLICT(id) DO UPDATE SET
         organization_id = excluded.organization_id,
         branch_id = excluded.branch_id,
         sale_number = excluded.sale_number,
         client_sale_number = COALESCE(sales.client_sale_number, excluded.client_sale_number),
         customer_id = excluded.customer_id,
         customer_name = excluded.customer_name,
         subtotal = excluded.subtotal,
         discount_amount = excluded.discount_amount,
         tax_amount = excluded.tax_amount,
         total_amount = excluded.total_amount,
         price_contract_id = excluded.price_contract_id,
         contract_name = excluded.contract_name,
         contract_discount_percentage = excluded.contract_discount_percentage,
         payment_method = excluded.payment_method,
         payment_status = excluded.payment_status,
         amount_paid = excluded.amount_paid,
         change_amount = excluded.change_amount,
         payment_reference = excluded.payment_reference,
         prescription_id = excluded.prescription_id,
         prescription_number = excluded.prescription_number,
         prescriber_name = excluded.prescriber_name,
         cashier_id = excluded.cashier_id,
         pharmacist_id = excluded.pharmacist_id,
         insurance_claim_number = excluded.insurance_claim_number,
         patient_copay_amount = excluded.patient_copay_amount,
         insurance_covered_amount = excluded.insurance_covered_amount,
         insurance_verified = excluded.insurance_verified,
         insurance_verified_at = excluded.insurance_verified_at,
         insurance_verified_by = excluded.insurance_verified_by,
         notes = excluded.notes,
         status = excluded.status,
         receipt_printed = excluded.receipt_printed,
         receipt_emailed = excluded.receipt_emailed,
         items_json = CASE WHEN excluded.items_json <> '[]' THEN excluded.items_json ELSE sales.items_json END,
         items_count = CASE WHEN excluded.items_json <> '[]' THEN excluded.items_count ELSE sales.items_count END,
         sync_status = CASE WHEN sales.sync_status = 'pending' THEN sales.sync_status ELSE excluded.sync_status END,
         sync_version = CASE WHEN sales.sync_status = 'pending' THEN sales.sync_version ELSE excluded.sync_version END,
         synced_at = CASE WHEN sales.sync_status = 'pending' THEN sales.synced_at ELSE excluded.synced_at END,
         updated_at = excluded.updated_at`,
      values: [
        item.id,
        item.organization_id,
        item.branch_id,
        item.sale_number,
        item.client_sale_number ?? null,
        item.customer_id ?? null,
        item.customer_name ?? null,
        item.subtotal,
        item.discount_amount,
        item.tax_amount,
        item.total_amount,
        item.price_contract_id ?? null,
        item.contract_name ?? null,
        item.contract_discount_percentage ?? null,
        item.payment_method,
        item.payment_status,
        item.amount_paid ?? null,
        item.change_amount ?? null,
        item.payment_reference ?? null,
        item.prescription_id ?? null,
        item.prescription_number ?? null,
        item.prescriber_name ?? null,
        item.cashier_id,
        item.pharmacist_id ?? null,
        item.insurance_claim_number ?? null,
        item.patient_copay_amount ?? null,
        item.insurance_covered_amount ?? null,
        item.insurance_verified ? 1 : 0,
        item.insurance_verified_at ?? null,
        item.insurance_verified_by ?? null,
        item.notes ?? null,
        item.status,
        item.receipt_printed ? 1 : 0,
        item.receipt_emailed ? 1 : 0,
        incomingItems,
        item.items_count ?? (item.items ? item.items.reduce((sum, item) => sum + (item.quantity ?? 0), 0) : 0),
        "synced",
        item.sync_version ?? 1,
        item.synced_at ?? null,
        item.updated_at ?? now,
        item.created_at ?? now,
      ],
    };
  });
  await executeStatements(db, statements);
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION V24 — event_outbox (Phase 2 event-sourced sync spine)
// ─────────────────────────────────────────────────────────────────────────────
//
// Stores locally-authored events waiting to be pushed to the server. The
// hash chain (hash_prev / hash_self) is computed in eventEnvelope.ts before
// appendToOutbox() is called. `status` tracks push progress:
//   pending            → not yet pushed
//   accepted           → server confirmed, projector ran
//   accepted_deferred  → server accepted but deps still unresolved
//   rejected_permanent → server will never accept; requires operator action
//   failed             → transient error; will be retried next cycle
//
// event_pull_seq in sync_meta tracks the highest event_log.seq successfully
// pulled from the server and applied locally.

async function migrate_v24(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS event_outbox (
      event_id          TEXT NOT NULL PRIMARY KEY,
      aggregate_type    TEXT NOT NULL,
      event_type        TEXT NOT NULL,
      aggregate_id      TEXT NOT NULL,
      org_id            TEXT NOT NULL,
      branch_id         TEXT NOT NULL,
      authored_by       TEXT NOT NULL,
      authored_at       TEXT NOT NULL,
      schema_version    INTEGER NOT NULL DEFAULT 1,
      payload           TEXT NOT NULL,
      dependencies      TEXT NOT NULL DEFAULT '[]',
      hash_prev         TEXT NOT NULL,
      hash_self         TEXT NOT NULL,
      status            TEXT NOT NULL DEFAULT 'pending',
      attempts          INTEGER NOT NULL DEFAULT 0,
      error_code        TEXT,
      error_message     TEXT,
      created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  await db.execute(
    "CREATE INDEX IF NOT EXISTS ix_event_outbox_status ON event_outbox (status, created_at)"
  );
  await db.execute("PRAGMA user_version = 24");
}

// ─────────────────────────────────────────────────────────────────────────────
// EVENT OUTBOX HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export interface OutboxEvent {
  event_id: string;
  aggregate_type: string;
  event_type: string;
  aggregate_id: string;
  org_id: string;
  branch_id: string;
  authored_by: string;
  authored_at: string;
  schema_version: number;
  payload: Record<string, unknown>;
  dependencies: string[];
  hash_prev: string;
  hash_self: string;
  status: string;
  attempts: number;
  error_code: string | null;
  error_message: string | null;
}

/** Return the hash_self of the last event written to the outbox, or GENESIS_HASH. */
export async function getOutboxTailHash(): Promise<string> {
  const db = await getDb();
  const rows = await db.select<{ hash_self: string }[]>(
    "SELECT hash_self FROM event_outbox ORDER BY created_at DESC, event_id DESC LIMIT 1"
  );
  return rows?.[0]?.hash_self ?? "0".repeat(64);
}

/** Append a fully-formed event envelope to the outbox. */
export async function appendToOutbox(event: OutboxEvent): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO event_outbox
      (event_id, aggregate_type, event_type, aggregate_id,
       org_id, branch_id, authored_by, authored_at, schema_version,
       payload, dependencies, hash_prev, hash_self, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending')
     ON CONFLICT(event_id) DO NOTHING`,
    [
      event.event_id,
      event.aggregate_type,
      event.event_type,
      event.aggregate_id,
      event.org_id,
      event.branch_id,
      event.authored_by,
      event.authored_at,
      event.schema_version,
      JSON.stringify(event.payload),
      JSON.stringify(event.dependencies),
      event.hash_prev,
      event.hash_self,
    ]
  );
}

/** Return up to `limit` events that need to be pushed (ordered oldest-first). */
export async function getPendingOutboxEvents(limit = 500): Promise<OutboxEvent[]> {
  const db = await getDb();
  const rows = await db.select<Array<Record<string, unknown>>>(
    `SELECT event_id, aggregate_type, event_type, aggregate_id,
            org_id, branch_id, authored_by, authored_at, schema_version,
            payload, dependencies, hash_prev, hash_self,
            status, attempts, error_code, error_message
       FROM event_outbox
      WHERE status IN ('pending', 'failed', 'accepted_deferred')
      ORDER BY created_at ASC, event_id ASC
      LIMIT $1`,
    [limit]
  );
  return rows.map((r) => ({
    event_id: r.event_id as string,
    aggregate_type: r.aggregate_type as string,
    event_type: r.event_type as string,
    aggregate_id: r.aggregate_id as string,
    org_id: r.org_id as string,
    branch_id: r.branch_id as string,
    authored_by: r.authored_by as string,
    authored_at: r.authored_at as string,
    schema_version: r.schema_version as number,
    payload: JSON.parse(r.payload as string),
    dependencies: JSON.parse(r.dependencies as string),
    hash_prev: r.hash_prev as string,
    hash_self: r.hash_self as string,
    status: r.status as string,
    attempts: r.attempts as number,
    error_code: (r.error_code ?? null) as string | null,
    error_message: (r.error_message ?? null) as string | null,
  }));
}

/** Update the push result for an outbox event. */
export async function markOutboxResult(
  eventId: string,
  status: string,
  error?: { code: string; message: string },
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE event_outbox
        SET status = $1,
            attempts = attempts + 1,
            error_code = $2,
            error_message = $3
      WHERE event_id = $4`,
    [status, error?.code ?? null, error?.message ?? null, eventId]
  );

  // The outbox status and the read model's sync_status are two different flags
  // and nothing reconciled them: a locally-created prescription stayed
  // sync_status='pending' for the rest of its life even after the server
  // accepted its event, because the projector that would have written 'synced'
  // never runs for the device's own event (syncEngine skips locally-authored
  // envelopes), and `cachePrescriptions` then refused to overwrite a 'pending'
  // row. Observed on a real device: local `active 1/1` against a server
  // `filled 0/1`, with the outbox row 'accepted'.
  if (status === "accepted") {
    await reconcileAcceptedAggregate(db, eventId);
  }
}

/**
 * An event is UNSENT while it can still go out.
 *
 * `accepted_deferred` is included deliberately: the server has parked it and it
 * has not been applied anywhere, so the aggregate is still not reconciled. It is
 * NOT a synonym for accepted.
 */
const UNSENT_EVENT_STATUSES = "('pending', 'failed', 'accepted_deferred')";

/**
 * Does this aggregate still have an event that has not reached the server?
 *
 * This is the guard the two callers below are built on. Both of them change or
 * discard local state, and neither may do so while an event for the same
 * aggregate is still in flight — that is how a locally-made edit gets silently
 * overwritten by server truth.
 */
export async function hasUnsentEventForAggregate(
  aggregateType: string,
  aggregateId: string,
): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ one: number }[]>(
    `SELECT 1 AS one FROM event_outbox
      WHERE aggregate_type = $1 AND aggregate_id = $2
        AND status IN ${UNSENT_EVENT_STATUSES}
      LIMIT 1`,
    [aggregateType, aggregateId]
  );
  return rows.length > 0;
}

/**
 * Aggregate type -> local read-model table, for the reconciled aggregates.
 *
 * Each entry was verified: the table exists in the device schema, carries a
 * `sync_status` column, and the aggregate_id written by the device's emitter is
 * that table's `id`.
 *
 * Verified and DELIBERATELY ABSENT:
 *   stock — the emitter writes `aggregate_type: "stock"` with
 *     `aggregate_id = adjustment.id`, but there is no `stock_adjustments` table
 *     in the local SQLite schema at all (StockAdjustment has no SyncTrackingMixin
 *     on the server and is write-once; localWrite.stockAdjustment skips the local
 *     INSERT and goes straight to the outbox). Nothing to flip.
 *   purchase_order — `purchase_orders` DOES have `sync_status` and the mapping is
 *     clear, so this one could be added safely. Left out only because it was not
 *     in scope for this change.
 */
const AGGREGATE_TABLES: Record<string, string> = {
  prescription: "prescriptions",
  customer: "customers",
  sale: "sales",
  drug_batch: "drug_batches",
  branch_inventory: "branch_inventory",
};

/**
 * After an event is accepted, mark its row 'synced' — but ONLY once the
 * aggregate has nothing left in flight.
 *
 * Ordering matters: `markOutboxResult` has already set this event to 'accepted',
 * so the remaining-unsent check sees the true remaining set. A prescription with
 * an accepted create and a still-pending edit stays 'pending', correctly, because
 * the edit is not on the server yet.
 *
 * Only 'accepted' reaches here. `rejected_permanent` deliberately does NOT mark
 * anything synced — the server never received it, so 'synced' would be a lie.
 * That leaves a permanently-rejected row stuck 'pending', which is a separate
 * pre-existing gap and is reported rather than silently papered over here.
 */
async function reconcileAcceptedAggregate(
  db: Database,
  eventId: string,
): Promise<void> {
  const rows = await db.select<{ aggregate_type: string; aggregate_id: string }[]>(
    "SELECT aggregate_type, aggregate_id FROM event_outbox WHERE event_id = $1 LIMIT 1",
    [eventId]
  );
  const row = rows[0];
  if (!row) return;

  const table = AGGREGATE_TABLES[row.aggregate_type];
  if (!table) return;

  // The safety interlock. Without this the "fix" would mark a row synced while
  // an edit for it is still queued, and the next server fetch would then
  // overwrite that edit.
  const stillUnsent = await db.select<{ one: number }[]>(
    `SELECT 1 AS one FROM event_outbox
      WHERE aggregate_type = $1 AND aggregate_id = $2
        AND status IN ${UNSENT_EVENT_STATUSES}
      LIMIT 1`,
    [row.aggregate_type, row.aggregate_id]
  );
  if (stillUnsent.length > 0) return;

  await db.execute(
    `UPDATE ${table} SET sync_status = 'synced', updated_at = $1 WHERE id = $2`,
    [new Date().toISOString(), row.aggregate_id]
  );
}

/** Return the number of outbox events pending push. */
export async function getPendingOutboxCount(): Promise<number> {
  const db = await getDb();
  const rows = await db.select<{ count: number }[]>(
    "SELECT COUNT(*) as count FROM event_outbox WHERE status IN ('pending', 'failed', 'accepted_deferred')"
  );
  return rows?.[0]?.count ?? 0;
}

// ────────────────────────────────────────────────��────────────────────────────
// EVENT PULL CURSOR
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `event_log.seq` is PER-ORGANISATION (UNIQUE (org_id, seq)), and the pull
 * endpoint filters on org_id from the JWT alone — it is not branch-scoped. The
 * cursor must therefore be scoped per org too.
 *
 * It previously lived in a single unscoped `sync_meta` row, so one device used
 * against two orgs (or against a test org whose log had grown large) carried a
 * high-water mark from one into the other and sat permanently above the head
 * of the second, receiving nothing while reporting itself healthy.
 */
function eventPullSeqKey(orgId?: string | null): string {
  return orgId ? `event_pull_seq:${orgId}` : "event_pull_seq:unknown-org";
}

/**
 * Last `event_log.seq` successfully pulled and applied for `orgId`.
 *
 * The legacy unscoped `event_pull_seq` row is deliberately NOT read: its value
 * is untrustworthy (it may belong to a different org entirely). A device that
 * has never synced under the new key therefore starts from 0 and replays the
 * org's log from the start, which is the safe direction. The old row is left in
 * place untouched.
 */
export async function getEventPullSeq(orgId?: string | null): Promise<number> {
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>(
    "SELECT value FROM sync_meta WHERE key = $1",
    [eventPullSeqKey(orgId)]
  );
  return rows?.[0]?.value ? Number(rows[0].value) : 0;
}

export async function setEventPullSeq(seq: number, orgId?: string | null): Promise<void> {
  const db = await getDb();
  await db.execute(
    "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
    [eventPullSeqKey(orgId), String(seq)]
  );
}

/**
 * Returns true when the given event_id is present in the local outbox,
 * meaning this client authored the event and already applied it locally.
 * Used by pullEvents() to skip re-applying own events.
 */
export async function isLocallyAuthored(eventId: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ event_id: string }[]>(
    "SELECT event_id FROM event_outbox WHERE event_id = $1 LIMIT 1",
    [eventId]
  );
  return rows.length > 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v25 — version_vector + pending_conflicts
// ─────────────────────────────────────────────────────────────────────────────

async function migrate_v25(db: Database): Promise<void> {
  // version_vector columns for the three reference-data tables.
  // ALTER TABLE ... ADD COLUMN IF NOT EXISTS is available in SQLite 3.37+.
  for (const table of ["customers", "drugs", "drug_categories"]) {
    try {
      await db.execute(
        `ALTER TABLE ${table} ADD COLUMN version_vector TEXT NOT NULL DEFAULT '{}'`
      );
    } catch {
      // Column already exists — safe to ignore.
    }
  }

  // Local mirror of server-side unresolved_conflicts. Populated during
  // pullEvents() so pharmacists can see conflicts without an extra API call.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS pending_conflicts (
      id              TEXT PRIMARY KEY,
      org_id          TEXT NOT NULL,
      aggregate_type  TEXT NOT NULL,
      aggregate_id    TEXT NOT NULL,
      event_id        TEXT,
      local_vector    TEXT NOT NULL DEFAULT '{}',
      local_snapshot  TEXT NOT NULL DEFAULT '{}',
      incoming_vector TEXT NOT NULL DEFAULT '{}',
      incoming_payload TEXT NOT NULL DEFAULT '{}',
      status          TEXT NOT NULL DEFAULT 'pending',
      resolved_at     TEXT,
      created_at      TEXT NOT NULL
    )
  `);
  await db.execute(
    "CREATE INDEX IF NOT EXISTS ix_pending_conflicts_status ON pending_conflicts (status, created_at)"
  );

  await db.execute("PRAGMA user_version = 25");
}

async function migrate_v26(db: Database): Promise<void> {
  // Drop cr-sqlite shadow tables now that CRR has been retired.
  // These tables only exist on devices where the crsqlite extension was
  // previously loaded; DROP IF EXISTS makes this safe on fresh installs.
  for (const t of [
    "crsql_changes",
    "crsql_clock",
    "crsql_pack_columns",
    "suppressed_crr_changes",
    "crr_audit_uploads",
    "customer_merge_directives",
  ]) {
    try {
      await db.execute(`DROP TABLE IF EXISTS ${t}`);
    } catch {
      // Ignore — table may not exist or extension may be absent.
    }
  }
  await db.execute("PRAGMA user_version = 26");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v27 — add customer columns required by localProjectors._customerCreated
// ─────────────────────────────────────────────────────────────────────────────

async function migrate_v27(db: Database): Promise<void> {
  // These columns were missing from the customers table schema (never added by
  // any earlier migration) but are referenced by _customerCreated in
  // localProjectors.ts. Add them idempotently — ALTER TABLE fails if the column
  // already exists; we catch and ignore that error.
  const customerCols: Array<[string, string]> = [
    ["address", "TEXT"],
    ["allergies", "TEXT"],
    ["chronic_conditions", "TEXT"],
    ["preferred_contact_method", "TEXT"],
    ["marketing_consent", "INTEGER NOT NULL DEFAULT 0"],
    ["insurance_card_image_url", "TEXT"],
  ];
  for (const [col, def] of customerCols) {
    try {
      await db.execute(`ALTER TABLE customers ADD COLUMN ${col} ${def}`);
    } catch {
      // Column already exists — safe to ignore.
    }
  }
  await db.execute("PRAGMA user_version = 27");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v28 — add stock_leases table for Phase 4 stock partitioning
// ─────────────────────────────────────────────────────────────────────────────

async function migrate_v28(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS stock_leases (
      id                 TEXT PRIMARY KEY,
      branch_id          TEXT NOT NULL,
      drug_id            TEXT NOT NULL,
      terminal_id        TEXT NOT NULL,
      leased_quantity    INTEGER NOT NULL DEFAULT 0,
      consumed_quantity  INTEGER NOT NULL DEFAULT 0,
      expires_at         TEXT NOT NULL,
      status             TEXT NOT NULL DEFAULT 'active',
      created_at         TEXT NOT NULL,
      updated_at         TEXT NOT NULL
    );
  `);
  await db.execute("PRAGMA user_version = 28");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v29 — drop legacy sync_queue
// ─────────────────────────────────────────────────────────────────────────────

async function migrate_v29(db: Database): Promise<void> {
  try {
    await db.execute("DROP TABLE IF EXISTS sync_queue");
  } catch {}
  await db.execute("PRAGMA user_version = 29");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v30 — drop orphaned CR-SQLite triggers and reset pull cursor
// ─────────────────────────────────────────────────────────────────────────────

export async function migrate_v30(db: Database): Promise<void> {
  // Discover and drop all orphaned CR-SQLite triggers from legacy migrations.
  // These triggers reference native C functions (such as crsql_internal_sync_bit) that
  // no longer exist in the standard rusqlite/SQLCipher runtime.
  try {
    const triggers = await db.select<{ name: string; sql: string }[]>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'"
    );
    for (const trig of triggers) {
      const name = trig.name || "";
      const sql = trig.sql || "";
      const isLegacyCrr =
        name.includes("__crsql_") ||
        name.startsWith("crsql_") ||
        sql.includes("crsql_internal_sync_bit") ||
        sql.includes("crsql_after_") ||
        sql.includes("crsql_changes") ||
        sql.includes("crsql_clock");
      if (isLegacyCrr) {
        await db.execute(`DROP TRIGGER IF EXISTS "${name}"`);
      }
    }
  } catch (err) {
    console.warn("[localDb] Failed inspecting/dropping legacy CR-SQLite triggers:", err);
  }

  // Ensure all CR-SQLite shadow tables are definitively dropped
  for (const t of [
    "crsql_changes",
    "crsql_clock",
    "crsql_pack_columns",
    "suppressed_crr_changes",
    "crr_audit_uploads",
    "customer_merge_directives",
  ]) {
    try {
      await db.execute(`DROP TABLE IF EXISTS ${t}`);
    } catch {}
  }

  // Reset pull cursor so previously failed/skipped events (e.g. drug_created,
  // drug_updated, drug_category_created) are re-pulled and projected cleanly.
  try {
    await db.execute(
      "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
      ["event_pull_seq", "0"]
    );
  } catch (err) {
    console.warn("[localDb] Failed resetting event_pull_seq in v30 migration:", err);
  }

  await db.execute("PRAGMA user_version = 30");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v31 — ensure prescription columns (special_instructions, verified_by, verified_at, created_offline_at)
// ─────────────────────────────────────────────────────────────────────────────

export async function migrate_v31(db: Database): Promise<void> {
  const columnsToAdd = [
    { name: "special_instructions", type: "TEXT" },
    { name: "verified_by", type: "TEXT" },
    { name: "verified_at", type: "TEXT" },
    { name: "created_offline_at", type: "TEXT" },
  ];

  for (const { name, type } of columnsToAdd) {
    try {
      await db.execute(`ALTER TABLE prescriptions ADD COLUMN ${name} ${type}`);
    } catch {
      // Column may already exist
    }
  }

  await db.execute("PRAGMA user_version = 31");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v32 — backfill branch_inventory.sellable_quantity
//
// sellable_quantity was declared NOT NULL DEFAULT 0 back when the column was
// added, on the understanding that "the next sync would populate it". No
// writer was ever added, so every existing row has been sitting at 0 while
// localRead.getSellableQuantity() reads that column first. Result: the POS cart
// reported "/0" and "Only 0 available" for drugs Inventory showed as stocked.
//
// One-time recompute of every existing row from local state. Runs at migration
// time rather than on read because getSellableQuantity must stay a pure read,
// and leaseEngine queries the column directly (WHERE sellable_quantity > 0).
// ─────────────────────────────────────────────────────────────────────────────

export async function migrate_v32(db: Database): Promise<void> {
  try {
    const rows = await db.select<{ branch_id: string; drug_id: string }[]>(
      "SELECT branch_id, drug_id FROM branch_inventory WHERE branch_id != '' AND drug_id != ''"
    );
    await refreshSellableForPairs(
      db,
      rows.map((r) => ({ branchId: String(r.branch_id), drugId: String(r.drug_id) }))
    );
  } catch (err) {
    // A device with a partially-built local DB (or an older schema missing
    // stock_leases) still gets to run. Leaving sellable_quantity at its default
    // is strictly better than refusing to open the database at all.
    console.warn("[localDb] v32 sellable_quantity backfill skipped:", err);
  }

  await db.execute("PRAGMA user_version = 32");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v33 — sync_event_failures
//
// Records events whose local projector threw. Previously a projector throw
// aborted the whole pull page and the cursor was left where it was, so one bad
// event starved every event after it forever with nothing recorded anywhere:
// the device just silently stopped advancing. This table makes each failure
// individually visible, retryable, and eventually quarantined.
// ─────────────────────────────────────────────────────────────────────────────

export async function migrate_v33(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS sync_event_failures (
      event_id        TEXT NOT NULL PRIMARY KEY,
      seq             INTEGER NOT NULL DEFAULT 0,
      event_type      TEXT NOT NULL DEFAULT '',
      aggregate_id    TEXT NOT NULL DEFAULT '',
      branch_id       TEXT NOT NULL DEFAULT '',
      error_message   TEXT NOT NULL DEFAULT '',
      attempts        INTEGER NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'pending',
      first_failed_at TEXT NOT NULL DEFAULT '',
      last_failed_at  TEXT NOT NULL DEFAULT ''
    )
  `);
  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_sync_event_failures_status ON sync_event_failures(status)"
  );
  await db.execute("PRAGMA user_version = 33");
}

// ──────────────────────────────────────────���──────────────────────────────────
// MIGRATION v34 — per-org pull cursor key + applied_events replay guard
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Replay guard for the projectors that are NOT idempotent.
 *
 * `_saleVoided`, `_prescriptionRefillUsed`, `_stockAdjusted` and
 * `_stockTransfer` apply pure increments/decrements with no existence check,
 * so applying the same event twice double-applies it. Every other projector is
 * an upsert or guarded by an existence check and is safe to replay.
 *
 * A cursor reset (or any re-pull after a stranded cursor) replays the log, so
 * these four need to know whether they have already run for a given event_id.
 * This table records that, written in the SAME local transaction as the
 * projection.
 *
 * Deliberately scoped to those four event types only: one row per applied event
 * for the whole log would grow without bound. `hasAppliedEvent` is consulted
 * only by the four guarded projectors, so rows accumulate only for events of
 * those types.
 */
export async function migrate_v34(db: Database): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS applied_events (
      event_id     TEXT NOT NULL PRIMARY KEY,
      org_id       TEXT NOT NULL DEFAULT '',
      seq          INTEGER NOT NULL DEFAULT 0,
      event_type   TEXT NOT NULL DEFAULT '',
      aggregate_id TEXT NOT NULL DEFAULT '',
      applied_at   TEXT NOT NULL DEFAULT ''
    )
  `);
  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_applied_events_seq ON applied_events(seq)"
  );
  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_applied_events_type ON applied_events(event_type)"
  );

  // The unscoped `event_pull_seq` row is intentionally NOT migrated: its value
  // may belong to a different organisation entirely, so carrying it forward
  // would reproduce exactly the bug v34 fixes. It is left in place, unread.
  await db.execute("PRAGMA user_version = 34");
}

/** True when this device has already applied the given event. */
export async function hasAppliedEvent(eventId: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ event_id: string }[]>(
    "SELECT event_id FROM applied_events WHERE event_id = $1 LIMIT 1",
    [eventId]
  );
  return rows.length > 0;
}

/**
 * Record that an event has been applied.
 *
 * MUST be called in the same local transaction as the projection it guards, so
 * the marker and the mutation commit or roll back together. A marker written
 * without its mutation would suppress the mutation on the next replay.
 */
export async function markEventApplied(
  db: Database,
  identity: {
    event_id: string;
    org_id?: string | null;
    seq?: number | null;
    event_type?: string | null;
    aggregate_id?: string | null;
  }
): Promise<void> {
  await db.execute(
    `INSERT INTO applied_events (event_id, org_id, seq, event_type, aggregate_id, applied_at)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT(event_id) DO NOTHING`,
    [
      identity.event_id,
      identity.org_id ?? "",
      Number(identity.seq ?? 0),
      identity.event_type ?? "",
      identity.aggregate_id ?? "",
      new Date().toISOString(),
    ]
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v36 — make prescriptions.prescriber_license nullable (P2)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * SQLite cannot `DROP NOT NULL`, so the column has to be rebuilt by copying the
 * table. That is why this is a rebuild and not an ALTER — every NOT NULL change
 * in this file already uses this shape (v15's `copyKeepingBoth`, v22's CRR
 * rebuild).
 *
 * The rebuild is hand-written rather than reusing v22's generic helper because
 * that helper assumes every NOT NULL column keeps a DEFAULT, which is exactly the
 * constraint being removed here. Reusing it would either re-add NOT NULL or give
 * every row a DEFAULT '' and quietly defeat the purpose.
 *
 * Rows are preserved verbatim: an existing NULL or '' stays as it is. See the
 * server migration e7a8b9c0d1e4 for why there is no data normalisation — '' and
 * NULL are treated as equivalent on read instead.
 *
 * The column list is read from PRAGMA rather than hardcoded, so a column added by
 * any other migration is carried across instead of silently dropped — which
 * happened to is_deleted before this was written.
 */
export async function migrate_v36(db: Database): Promise<void> {
  const info = await db.select<{ name: string; notnull: number }[]>(
    "PRAGMA table_info(prescriptions)"
  );
  const licence = info.find((c) => c.name === "prescriber_license");
  // Already nullable, or the table is not the shape we expect. Either way there is
  // nothing to do, and rebuilding would be pure risk.
  if (!licence || licence.notnull === 0) {
    await db.execute("PRAGMA user_version = 36");
    return;
  }

  const collist = info.map((c) => c.name).join(", ");
  await db.execute("BEGIN IMMEDIATE");
  try {
    await db.execute("ALTER TABLE prescriptions RENAME TO prescriptions_v35");
    // Same DDL as the v22 table (localDb.ts:1583-1611) with one difference:
    // prescriber_license has no NOT NULL.
    await db.execute(`
      CREATE TABLE prescriptions (
        id                    TEXT NOT NULL PRIMARY KEY,
        organization_id       TEXT NOT NULL DEFAULT '',
        branch_id             TEXT NOT NULL DEFAULT '',
        prescription_number   TEXT NOT NULL DEFAULT '',
        customer_id           TEXT NOT NULL DEFAULT '',
        prescriber_name       TEXT NOT NULL DEFAULT '',
        prescriber_license    TEXT,
        prescriber_phone      TEXT,
        prescriber_address    TEXT,
        issue_date            TEXT NOT NULL DEFAULT '',
        expiry_date           TEXT,
        diagnosis             TEXT,
        notes                 TEXT,
        special_instructions  TEXT,
        medications           TEXT NOT NULL DEFAULT '[]',
        refills_allowed       INTEGER NOT NULL DEFAULT 0,
        refills_remaining     INTEGER NOT NULL DEFAULT 0,
        last_refill_date      TEXT,
        status                TEXT NOT NULL DEFAULT 'active',
        verified_by           TEXT,
        verified_at           TEXT,
        created_offline_at    TEXT,
        is_deleted            INTEGER NOT NULL DEFAULT 0,
        sync_status           TEXT NOT NULL DEFAULT 'synced',
        sync_version          INTEGER NOT NULL DEFAULT 1,
        synced_at             TEXT,
        updated_at            TEXT NOT NULL DEFAULT '',
        created_at            TEXT NOT NULL DEFAULT ''
      )
    `);
    await db.execute(
      `INSERT INTO prescriptions (${collist}) SELECT ${collist} FROM prescriptions_v35`
    );
    await db.execute("DROP TABLE prescriptions_v35");
    await db.execute("PRAGMA user_version = 36");
    await db.execute("COMMIT");
  } catch (e) {
    await db.execute("ROLLBACK");
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATION v35 — one-time purge of cross-organization price contracts
// ─────────────────────────────────────────────────────────────────────────────

/**
 * REMOVES price_contracts rows that belong to an organization other than the
 * signed-in one.
 *
 * WHY THIS IS NEEDED
 * ------------------
 * `_priceContractCreated` uses `INSERT OR IGNORE`, so replaying an event for a
 * contract that already exists locally never UPDATES it. An E2E fixture had
 * seeded NHIS-2026 into this device under a test organization id
 * (11111111-...). The real log later replayed the same contract id carrying the
 * real org, and the projector silently kept the poisoned row.
 *
 * `getAvailableContractsForPos` filters on the signed-in org, so that row is
 * invisible: the POS shows "Select a price contract" and the sale button stays
 * disabled, with nothing on screen to explain it. A replay cannot repair it,
 * because the projector will not overwrite an existing row — so the fix has to
 * happen once, here.
 *
 * Deletion, not relabelling: an earlier draft of this migration rewrote foreign
 * rows to the current org, which is strictly worse — it would have made another
 * organization's contract OFFERABLE to this cashier. These rows belong to a
 * different tenant and this device has no use for them; if that org is ever
 * signed into on this device again, its contracts return with the next sync.
 */
export async function migrate_v35(db: Database, organizationId?: string | null): Promise<void> {
  if (organizationId) {
    await db.execute(
      "DELETE FROM price_contracts WHERE organization_id IS NULL OR organization_id <> $1",
      [organizationId]
    );
  }
  await db.execute("PRAGMA user_version = 35");
}

/**
 * Runs the v35 repair once the signed-in organization is known.
 *
 * Returns how many foreign rows were removed, so the caller can log it. Safe to
 * call repeatedly: after the first run there is nothing left to delete.
 */
export async function repairCrossOrgPriceContracts(organizationId: string): Promise<number> {
  const db = await getDb();
  const before = await db.select<{ n: number }[]>(
    "SELECT COUNT(*) AS n FROM price_contracts "
    + "WHERE organization_id IS NULL OR organization_id <> $1",
    [organizationId]
  );
  const removed = Number(before?.[0]?.n ?? 0);
  if (removed > 0) {
    await migrate_v35(db, organizationId);
  }
  return removed;
}

/**
 * MIGRATION v37 — remove customers belonging to another organization.
 *
 * Same shape and same reasoning as the v35 price-contract repair, one table over.
 * WHY THIS IS NEEDED
 * ------------------
 * The device held 49 `customers` rows under the E2E sentinel org
 * `11111111-...`, including Kwame Nkrumah (88888888-...), whose real-org
 * `customer_created` (event_log seq 25) had been dropped on arrival because
 * `_customerCreated` is `INSERT OR IGNORE` on the primary key. Nothing could
 * ever repair that row: `organization_id` is absent from the
 * `_customerUpdated` UPDATABLE list, so it is written exactly once, on insert.
 *
 * Deletion, not relabelling: relabelling would hand another tenant's customers
 * to this pharmacy, which is strictly worse than having none of them. Rows
 * belonging to a different org are useless here; if that org is ever signed into
 * on this device again, its customers return with the next sync.
 *
 * The signed-in org is only known at login, so the migration itself is a no-op
 * during the schema chain (like v35) and the work happens in
 * `repairCrossOrgCustomers`, called from the auth store.
 *
 * SAFETY: a foreign row that still has an UNSENT event in the outbox is kept.
 * Deleting it would orphan work this device has not yet handed to the server.
 * 'synced' means already delivered, so those rows are safe to remove.
 */
export async function migrate_v37(db: Database, organizationId?: string | null): Promise<void> {
  if (organizationId) {
    await db.execute(
      `DELETE FROM customers
        WHERE (organization_id IS NULL OR organization_id <> $1)
          AND id NOT IN (
            SELECT aggregate_id FROM event_outbox
             WHERE aggregate_type = 'customer'
               AND status IN ('pending', 'failed', 'accepted_deferred')
          )`,
      [organizationId],
    );
  }
  await db.execute("PRAGMA user_version = 37");
}

export async function migrate_v39(db: Database): Promise<void> {
  await db.execute("BEGIN IMMEDIATE");
  try {
    for (const table of ["sales", "sales_crr"]) {
      const columns = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
      if (columns.length === 0) continue;
      if (!columns.some((column) => column.name === "stock_effect_state")) {
        await db.execute(
          `ALTER TABLE ${table} ADD COLUMN stock_effect_state TEXT NOT NULL DEFAULT 'pending'`,
        );
        await db.execute(
          `UPDATE ${table} SET stock_effect_state = 'unknown'`,
        );
      }
    }
    await db.execute(
      "CREATE INDEX IF NOT EXISTS idx_sales_stock_effect_state ON sales (stock_effect_state)",
    );
    await db.execute("PRAGMA user_version = 39");
    await db.execute("COMMIT");
  } catch (error) {
    await db.execute("ROLLBACK");
    throw error;
  }
}

/**
 * Tracks prescription-sale reversals confirmed by the server. Without this
 * marker, an initial dispense that was fully returned and restocked would
 * still look like a prior dispense to the offline checkout guard.
 */
export async function migrate_v40(db: Database): Promise<void> {
  await db.execute("BEGIN IMMEDIATE");
  try {
    for (const table of ["sales", "sales_crr"]) {
      const columns = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
      if (columns.length === 0) continue;
      if (!columns.some((column) => column.name === "prescription_dispense_reversed")) {
        await db.execute(
          `ALTER TABLE ${table} ADD COLUMN prescription_dispense_reversed INTEGER NOT NULL DEFAULT 0`,
        );
      }
    }
    await db.execute("PRAGMA user_version = 40");
    await db.execute("COMMIT");
  } catch (error) {
    await db.execute("ROLLBACK");
    throw error;
  }
}

/**
 * Retain the device-generated sale number after the server assigns the
 * authoritative branch/date sequence. Existing offline rows have their
 * OFFLINE- value copied before any server number is adopted.
 */
export async function migrate_v41(db: Database): Promise<void> {
  await db.execute("BEGIN IMMEDIATE");
  try {
    for (const table of ["sales", "sales_crr"]) {
      const columns = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
      if (columns.length === 0) continue;
      if (!columns.some((column) => column.name === "client_sale_number")) {
        await db.execute(
          `ALTER TABLE ${table} ADD COLUMN client_sale_number TEXT`,
        );
      }
      await db.execute(
        `UPDATE ${table}
            SET client_sale_number = sale_number
          WHERE sale_number LIKE 'OFFLINE-%'
            AND client_sale_number IS NULL`,
      );
    }
    await db.execute("PRAGMA user_version = 41");
    await db.execute("COMMIT");
  } catch (error) {
    await db.execute("ROLLBACK");
    throw error;
  }
}

export async function migrate_v38(db: Database): Promise<void> {
  await db.execute("BEGIN IMMEDIATE");
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS price_contract_availability (
        organization_id TEXT NOT NULL,
        user_id         TEXT NOT NULL,
        branch_id       TEXT NOT NULL,
        contract_id     TEXT NOT NULL,
        cached_at       TEXT NOT NULL,
        PRIMARY KEY (user_id, branch_id, contract_id)
      )
    `);
    await db.execute(
      "CREATE INDEX IF NOT EXISTS idx_price_contract_availability_org_branch "
      + "ON price_contract_availability (organization_id, branch_id)"
    );
    for (const table of ["sales", "sales_crr"]) {
      const columns = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
      if (columns.length === 0) continue;
      if (!columns.some((column) => column.name === "contract_resolution")) {
        await db.execute(`ALTER TABLE ${table} ADD COLUMN contract_resolution TEXT`);
      }
    }
    await db.execute("PRAGMA user_version = 38");
    await db.execute("COMMIT");
  } catch (error) {
    await db.execute("ROLLBACK");
    throw error;
  }
}

/**
 * Runs the v37 repair once the signed-in organization is known.
 *
 * Returns how many foreign rows were removed, so the caller can log it. Safe to
 * call repeatedly: after the first run there is nothing left to delete. Never
 * throws for data reasons - a failure here must not block sign-in.
 */
export async function repairCrossOrgCustomers(organizationId: string): Promise<number> {
  const db = await getDb();
  const before = await db.select<{ n: number }[]>(
    "SELECT COUNT(*) AS n FROM customers "
    + "WHERE (organization_id IS NULL OR organization_id <> $1) "
    + "AND id NOT IN (SELECT aggregate_id FROM event_outbox "
    + "WHERE aggregate_type = 'customer' "
    + "AND status IN ('pending', 'failed', 'accepted_deferred'))",
    [organizationId],
  );
  const removed = Number(before?.[0]?.n ?? 0);
  if (removed > 0) {
    await migrate_v37(db, organizationId);
  }
  return removed;
}

/**
 * One-time repair for rows already stuck at sync_status='pending' with nothing
 * left in flight.
 *
 * `reconcileAcceptedAggregate` only runs at the moment an event is accepted, so
 * rows that were already stranded before this code existed (the device had a
 * pending `customer_created` sitting next to an 'accepted' one) would stay
 * pending forever. This sweeps them once per table.
 *
 * The predicate is deliberately identical to the runtime rule: 'pending' AND no
 * outbox row for that aggregate in an unsent state. 'conflict' is NOT swept -
 * that is a real unresolved conflict awaiting a human.
 *
 * Returns per-table counts so the caller can log them. Non-fatal by design.
 */
export async function repairStalePendingMarkers(): Promise<Record<string, number>> {
  const db = await getDb();
  const counts: Record<string, number> = {};
  const now = new Date().toISOString();
  for (const [aggregateType, table] of Object.entries(AGGREGATE_TABLES)) {
    try {
      const before = await db.select<{ n: number }[]>(
        `SELECT COUNT(*) AS n FROM ${table}
          WHERE sync_status = 'pending'
            AND id NOT IN (
              SELECT aggregate_id FROM event_outbox
               WHERE aggregate_type = $1 AND status IN ${UNSENT_EVENT_STATUSES}
            )`,
        [aggregateType],
      );
      const stranded = Number(before?.[0]?.n ?? 0);
      if (stranded > 0) {
        await db.execute(
          `UPDATE ${table} SET sync_status = 'synced', updated_at = $1
            WHERE sync_status = 'pending'
              AND id NOT IN (
                SELECT aggregate_id FROM event_outbox
                 WHERE aggregate_type = $2 AND status IN ${UNSENT_EVENT_STATUSES}
              )`,
          [now, aggregateType],
        );
      }
      counts[table] = stranded;
    } catch (err) {
      // One bad table must not stop the rest, and must never block sign-in.
      console.warn(`[localDb] stale-pending repair skipped for ${table}:`, err);
      counts[table] = 0;
    }
  }
  return counts;
}

/** Attempts allowed before an event is quarantined and never retried again. */
export const MAX_PROJECTION_ATTEMPTS = 3;

export interface EventProjectionFailure {
  event_id: string;
  seq: number;
  event_type: string;
  aggregate_id: string;
  branch_id: string;
  error_message: string;
  attempts: number;
  status: "pending" | "quarantined";
  first_failed_at: string;
  last_failed_at: string;
}

/**
 * Record (or bump) a failed local projection. Reaching MAX_PROJECTION_ATTEMPTS
 * flips the row to 'quarantined', which keeps it visible but stops automatic
 * retries so one poison event cannot consume a retry slot on every cycle
 * forever.
 */
/** The envelope fields failure tracking needs. */
export interface EventFailureIdentity {
  event_id: string;
  seq?: number | null;
  event_type: string;
  aggregate_id: string;
  branch_id?: string | null;
}

export async function recordEventProjectionFailure(
  db: Database,
  envelope: EventFailureIdentity,
  error: unknown
): Promise<void> {
  const now = new Date().toISOString();
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);

  const existing = await db.select<{ attempts: number; first_failed_at: string }[]>(
    "SELECT attempts, first_failed_at FROM sync_event_failures WHERE event_id = $1",
    [envelope.event_id]
  );
  const prior = existing?.[0];
  const attempts = (prior?.attempts ?? 0) + 1;
  const status = attempts >= MAX_PROJECTION_ATTEMPTS ? "quarantined" : "pending";

  await db.execute(
    `INSERT INTO sync_event_failures
       (event_id, seq, event_type, aggregate_id, branch_id, error_message,
        attempts, status, first_failed_at, last_failed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT(event_id) DO UPDATE SET
       error_message = excluded.error_message,
       attempts      = excluded.attempts,
       status        = excluded.status,
       last_failed_at= excluded.last_failed_at`,
    [
      envelope.event_id,
      envelope.seq ?? 0,
      envelope.event_type,
      envelope.aggregate_id,
      envelope.branch_id ?? "",
      message,
      attempts,
      status,
      prior?.first_failed_at ?? now,
      now,
    ]
  );
}

/** Failures still eligible for an automatic retry (not yet quarantined). */
export async function listRetryableEventFailures(db: Database): Promise<EventProjectionFailure[]> {
  return db.select<EventProjectionFailure[]>(
    `SELECT * FROM sync_event_failures
      WHERE status = 'pending'
      ORDER BY seq ASC, event_id ASC`,
    []
  );
}

export async function listEventProjectionFailures(db: Database): Promise<EventProjectionFailure[]> {
  return db.select<EventProjectionFailure[]>(
    "SELECT * FROM sync_event_failures ORDER BY seq ASC, event_id ASC",
    []
  );
}

/**
 * Drop the failure record for an event that has since applied. Called on a
 * successful projection so the table reflects reality rather than history.
 */
export async function clearEventProjectionFailure(db: Database, eventId: string): Promise<void> {
  await db.execute("DELETE FROM sync_event_failures WHERE event_id = $1", [eventId]);
}

export async function countEventProjectionFailures(
  db: Database
): Promise<{ failed: number; quarantined: number }> {
  const rows = await db.select<{ status: string; n: number }[]>(
    "SELECT status, COUNT(*) AS n FROM sync_event_failures GROUP BY status",
    []
  );
  const failed = Number(rows?.find((r) => r.status === "pending")?.n ?? 0);
  const quarantined = Number(rows?.find((r) => r.status === "quarantined")?.n ?? 0);
  return { failed, quarantined };
}

export async function ensurePrescriptionSchema(db: Database): Promise<void> {
  const columnsToAdd = [
    { name: "special_instructions", type: "TEXT" },
    { name: "verified_by", type: "TEXT" },
    { name: "verified_at", type: "TEXT" },
    { name: "created_offline_at", type: "TEXT" },
  ];

  try {
    const tableInfo = await db.select<{ name: string }[]>("PRAGMA table_info(prescriptions)");
    const existingCols = new Set(tableInfo.map((col) => col.name));

    for (const { name, type } of columnsToAdd) {
      if (!existingCols.has(name)) {
        try {
          await db.execute(`ALTER TABLE prescriptions ADD COLUMN ${name} ${type}`);
        } catch {
          // Ignored if concurrently added
        }
      }
    }
  } catch (err) {
    console.warn("[localDb] ensurePrescriptionSchema warning:", err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// VERSION VECTOR HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export type VectorClock = Record<string, number>;

/** Read the stored version_vector for a row. Returns {} if not found. */
export async function getVersionVector(
  table: "customers" | "drugs" | "drug_categories",
  id: string
): Promise<VectorClock> {
  const db = await getDb();
  const rows = await db.select<{ version_vector: string }[]>(
    `SELECT version_vector FROM ${table} WHERE id = $1 LIMIT 1`,
    [id]
  );
  if (!rows.length) return {};
  try {
    return JSON.parse(rows[0].version_vector) as VectorClock;
  } catch {
    return {};
  }
}

/** Persist a version_vector for a row after applying a pulled event. */
export async function setVersionVector(
  table: "customers" | "drugs" | "drug_categories",
  id: string,
  vec: VectorClock
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE ${table} SET version_vector = $1 WHERE id = $2`,
    [JSON.stringify(vec), id]
  );
}

/** Bump own branch component and return the new vector (does NOT persist). */
export function bumpVector(vec: VectorClock, branchId: string): VectorClock {
  return { ...vec, [branchId]: (vec[branchId] ?? 0) + 1 };
}

// ─────────────────────────────────────────────────────────────────────────────
// PENDING CONFLICTS HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export interface PendingConflict {
  id: string;
  org_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_id: string | null;
  local_vector: VectorClock;
  local_snapshot: Record<string, unknown>;
  incoming_vector: VectorClock;
  incoming_payload: Record<string, unknown>;
  status: string;
  resolved_at: string | null;
  created_at: string;
}

/** Replace the local conflict cache with the latest data from the server. */
export async function upsertPendingConflicts(conflicts: PendingConflict[]): Promise<void> {
  const db = await getDb();
  for (const c of conflicts) {
    await db.execute(
      `INSERT INTO pending_conflicts
         (id, org_id, aggregate_type, aggregate_id, event_id,
          local_vector, local_snapshot, incoming_vector, incoming_payload,
          status, resolved_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         resolved_at = excluded.resolved_at`,
      [
        c.id, c.org_id, c.aggregate_type, c.aggregate_id, c.event_id ?? null,
        JSON.stringify(c.local_vector),
        JSON.stringify(c.local_snapshot),
        JSON.stringify(c.incoming_vector),
        JSON.stringify(c.incoming_payload),
        c.status, c.resolved_at ?? null, c.created_at,
      ]
    );
  }
}

/** Return all pending (unresolved) event-spine conflicts from the local cache. */
export async function getEventConflicts(): Promise<PendingConflict[]> {
  const db = await getDb();
  const rows = await db.select<Record<string, string>[]>(
    "SELECT * FROM pending_conflicts WHERE status = 'pending' ORDER BY created_at DESC"
  );
  return rows.map((r) => ({
    id: r.id,
    org_id: r.org_id,
    aggregate_type: r.aggregate_type,
    aggregate_id: r.aggregate_id,
    event_id: r.event_id ?? null,
    local_vector: _parseVec(r.local_vector),
    local_snapshot: _parseObj(r.local_snapshot),
    incoming_vector: _parseVec(r.incoming_vector),
    incoming_payload: _parseObj(r.incoming_payload),
    status: r.status,
    resolved_at: r.resolved_at ?? null,
    created_at: r.created_at,
  }));
}

function _parseVec(s: string): VectorClock {
  try { return JSON.parse(s) as VectorClock; } catch { return {}; }
}

function _parseObj(s: string): Record<string, unknown> {
  try { return JSON.parse(s) as Record<string, unknown>; } catch { return {}; }
}
