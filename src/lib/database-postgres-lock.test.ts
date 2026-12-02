import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const postgresMocks = vi.hoisted(() => ({
  begin: vi.fn(),
  poolTransactionEvents: [] as string[],
  poolUnsafe: vi.fn(),
  reserve: vi.fn(),
  transactionUnsafe: vi.fn(),
}));

vi.mock("postgres", () => ({
  default: vi.fn(() => ({
    begin: postgresMocks.begin,
    reserve: postgresMocks.reserve,
    unsafe: postgresMocks.poolUnsafe,
  })),
}));

import { getDatabase, resetDatabaseForTests } from "./database";
import { migrations } from "./database-migrations";

const LOCK_ID = "741824936502";

type MockTransaction = {
  unsafe: typeof postgresMocks.transactionUnsafe;
  savepoint: (work: (transaction: MockTransaction) => unknown) => Promise<unknown>;
};

const mockTransaction: MockTransaction = {
  unsafe: postgresMocks.transactionUnsafe,
  async savepoint(work) {
    postgresMocks.poolTransactionEvents.push("SAVEPOINT");
    try {
      const result = await work(mockTransaction);
      postgresMocks.poolTransactionEvents.push("RELEASE");
      return result;
    } catch (error) {
      postgresMocks.poolTransactionEvents.push("ROLLBACK TO SAVEPOINT");
      throw error;
    }
  },
};

describe("PostgreSQL migration locking", () => {
  beforeEach(() => {
    postgresMocks.poolUnsafe.mockReset();
    postgresMocks.begin.mockReset();
    postgresMocks.reserve.mockReset();
    postgresMocks.transactionUnsafe.mockReset();
    postgresMocks.poolTransactionEvents.length = 0;
    postgresMocks.begin.mockImplementation(async (work: (transaction: MockTransaction) => unknown) => {
      postgresMocks.poolTransactionEvents.push("BEGIN");
      try {
        const result = await work(mockTransaction);
        postgresMocks.poolTransactionEvents.push("COMMIT");
        return result;
      } catch (error) {
        postgresMocks.poolTransactionEvents.push("ROLLBACK");
        throw error;
      }
    });
    postgresMocks.poolUnsafe.mockImplementation(async (sql: string) =>
      sql === "SELECT version FROM schema_migrations" ? migrations.map((migration) => ({ version: migration.version })) : []);
    vi.stubEnv("DATABASE_URL", "postgresql://example.invalid/portfolio");
    vi.stubEnv("NODE_ENV", "test");
    resetDatabaseForTests();
  });

  afterEach(() => {
    resetDatabaseForTests();
    vi.unstubAllEnvs();
  });

  it("skips the migration lock when every migration is already applied", async () => {
    postgresMocks.poolUnsafe.mockImplementation(async (sql: string) =>
      sql === "SELECT version FROM schema_migrations" ? migrations.map((migration) => ({ version: migration.version })) : []);

    await getDatabase();

    expect(postgresMocks.poolUnsafe.mock.calls.map(([sql]) => sql)).toEqual(["SELECT version FROM schema_migrations"]);
    expect(postgresMocks.begin).not.toHaveBeenCalled();
    expect(postgresMocks.reserve).not.toHaveBeenCalled();
  });

  it("runs the transaction-scoped lock and migration checks in one transaction", async () => {
    postgresMocks.poolUnsafe.mockRejectedValue(new Error('relation "schema_migrations" does not exist'));
    postgresMocks.transactionUnsafe.mockImplementation(async (sql: string) =>
      sql === "SELECT version FROM schema_migrations" ? migrations.map((migration) => ({ version: migration.version })) : []);

    await getDatabase();

    expect(postgresMocks.reserve).not.toHaveBeenCalled();
    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "COMMIT"]);
    expect(postgresMocks.transactionUnsafe.mock.calls.map(([sql]) => sql)).toEqual([
      "SET LOCAL lock_timeout = '30s'",
      `SELECT pg_advisory_xact_lock(${LOCK_ID})`,
      "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
      "SELECT version FROM schema_migrations",
    ]);
    expect(postgresMocks.transactionUnsafe.mock.calls.some(([sql]) => String(sql).includes("advisory_unlock"))).toBe(false);
  });

  it("runs a pending migration in a savepoint inside the locked transaction", async () => {
    const pendingMigration = migrations.at(-1)!;
    postgresMocks.poolUnsafe.mockResolvedValue(migrations.slice(0, -1).map((migration) => ({ version: migration.version })));
    postgresMocks.transactionUnsafe.mockImplementation(async (sql: string) =>
      sql === "SELECT version FROM schema_migrations" ? migrations.slice(0, -1).map((migration) => ({ version: migration.version })) : []);

    await getDatabase();

    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "SAVEPOINT", "RELEASE", "COMMIT"]);
    expect(postgresMocks.transactionUnsafe.mock.calls.map(([sql]) => sql)).toEqual([
      "SET LOCAL lock_timeout = '30s'",
      `SELECT pg_advisory_xact_lock(${LOCK_ID})`,
      "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
      "SELECT version FROM schema_migrations",
      ...(pendingMigration.postgresStatements ?? pendingMigration.statements),
      "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)",
    ]);
  });

  it("rolls back the whole locked transaction when a migration fails", async () => {
    const pendingMigration = migrations.at(-1)!;
    const statements = pendingMigration.postgresStatements ?? pendingMigration.statements;
    const failure = new Error("migration statement failed");
    postgresMocks.poolUnsafe.mockResolvedValue([]);
    postgresMocks.transactionUnsafe.mockImplementation(async (sql: string) => {
      if (sql === "SELECT version FROM schema_migrations") {
        return migrations.slice(0, -1).map((migration) => ({ version: migration.version }));
      }
      if (sql === statements[1]) throw failure;
      return [];
    });

    await expect(getDatabase()).rejects.toBe(failure);

    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "SAVEPOINT", "ROLLBACK TO SAVEPOINT", "ROLLBACK"]);
  });

  it("executes a guarded publication in one PostgreSQL transaction and skips writes when the fence fails", async () => {
    const database = await getDatabase();
    postgresMocks.transactionUnsafe
      .mockResolvedValueOnce([{ owner_id: "current-owner" }])
      .mockResolvedValueOnce([]);

    await expect(database.guardedBatch(
      { sql: "UPDATE sync_leases SET acquired_until = ? WHERE owner_id = ? RETURNING owner_id", args: ["later", "current-owner"] },
      [{ sql: "UPDATE portfolios SET is_indexed = ? WHERE learning_space_id = ?", args: [1, "space-5"] }],
    )).resolves.toBe(true);
    expect(postgresMocks.transactionUnsafe).toHaveBeenNthCalledWith(1,
      "UPDATE sync_leases SET acquired_until = $1 WHERE owner_id = $2 RETURNING owner_id", ["later", "current-owner"]);
    expect(postgresMocks.transactionUnsafe).toHaveBeenNthCalledWith(2,
      "UPDATE portfolios SET is_indexed = $1 WHERE learning_space_id = $2", [1, "space-5"]);

    postgresMocks.transactionUnsafe.mockReset().mockResolvedValueOnce([]);
    await expect(database.guardedBatch(
      { sql: "UPDATE sync_leases SET acquired_until = ? WHERE owner_id = ? RETURNING owner_id", args: ["later", "stale-owner"] },
      [{ sql: "UPDATE portfolios SET is_indexed = 0", args: [] }],
    )).resolves.toBe(false);
    expect(postgresMocks.transactionUnsafe).toHaveBeenCalledOnce();
  });

  it("uses postgres.js transactions for ordinary pooled batches", async () => {
    const database = await getDatabase();
    postgresMocks.transactionUnsafe.mockResolvedValue([]);
    postgresMocks.poolUnsafe.mockClear();
    postgresMocks.poolTransactionEvents.length = 0;

    await database.batch([
      { sql: "UPDATE portfolios SET is_indexed = ? WHERE id = ?", args: [1, "portfolio-1"] },
      { sql: "UPDATE sections SET is_indexed = ? WHERE portfolio_id = ?", args: [1, "portfolio-1"] },
    ]);

    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "COMMIT"]);
    expect(postgresMocks.transactionUnsafe).toHaveBeenNthCalledWith(1,
      "UPDATE portfolios SET is_indexed = $1 WHERE id = $2", [1, "portfolio-1"]);
    expect(postgresMocks.transactionUnsafe).toHaveBeenNthCalledWith(2,
      "UPDATE sections SET is_indexed = $1 WHERE portfolio_id = $2", [1, "portfolio-1"]);
    expect(postgresMocks.poolUnsafe).not.toHaveBeenCalled();
  });

  it("lets postgres.js roll back an ordinary pooled batch failure", async () => {
    const database = await getDatabase();
    const failure = new Error("pooled statement failed");
    postgresMocks.transactionUnsafe
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(failure);
    postgresMocks.poolUnsafe.mockClear();
    postgresMocks.poolTransactionEvents.length = 0;

    await expect(database.batch([
      { sql: "UPDATE portfolios SET is_indexed = 1", args: [] },
      { sql: "UPDATE sections SET is_indexed = 1", args: [] },
    ])).rejects.toBe(failure);

    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "ROLLBACK"]);
    expect(postgresMocks.poolUnsafe).not.toHaveBeenCalled();
  });
});
