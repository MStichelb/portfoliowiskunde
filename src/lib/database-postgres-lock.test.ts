import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const postgresMocks = vi.hoisted(() => ({
  begin: vi.fn(),
  poolTransactionEvents: [] as string[],
  poolUnsafe: vi.fn(),
  transactionUnsafe: vi.fn(),
}));

vi.mock("postgres", () => ({
  default: vi.fn(() => ({
    begin: postgresMocks.begin,
    unsafe: postgresMocks.poolUnsafe,
  })),
}));

import { getDatabase, resetDatabaseForTests } from "./database";
import { migrations } from "./database-migrations";

const LOCK_SQL = "SELECT pg_try_advisory_xact_lock(741824936502) AS acquired";
const CREATE_SQL = "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)";
const RECHECK_SQL = "SELECT version FROM schema_migrations WHERE version = $1";
const INSERT_SQL = "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)";
const pendingMigration = migrations.at(-1)!;
const pendingStatements = pendingMigration.postgresStatements ?? pendingMigration.statements;

function transactionSql(): string[] {
  return postgresMocks.transactionUnsafe.mock.calls.map(([sql]) => sql);
}

function appliedVersions(applied: typeof migrations) {
  return applied.map((migration) => ({ version: migration.version }));
}

describe("PostgreSQL migration locking", () => {
  beforeEach(() => {
    postgresMocks.poolUnsafe.mockReset();
    postgresMocks.begin.mockReset();
    postgresMocks.transactionUnsafe.mockReset();
    postgresMocks.poolTransactionEvents.length = 0;
    postgresMocks.begin.mockImplementation(async (work: (transaction: { unsafe: typeof postgresMocks.transactionUnsafe }) => unknown) => {
      postgresMocks.poolTransactionEvents.push("BEGIN");
      try {
        const result = await work({ unsafe: postgresMocks.transactionUnsafe });
        postgresMocks.poolTransactionEvents.push("COMMIT");
        return result;
      } catch (error) {
        postgresMocks.poolTransactionEvents.push("ROLLBACK");
        throw error;
      }
    });
    postgresMocks.poolUnsafe.mockImplementation(async (sql: string) =>
      sql === "SELECT version FROM schema_migrations" ? appliedVersions(migrations) : []);
    postgresMocks.transactionUnsafe.mockImplementation(async (sql: string) => sql === LOCK_SQL ? [{ acquired: true }] : []);
    vi.stubEnv("DATABASE_URL", "postgresql://example.invalid/portfolio");
    vi.stubEnv("NODE_ENV", "test");
    resetDatabaseForTests();
  });

  afterEach(() => {
    resetDatabaseForTests();
    vi.unstubAllEnvs();
  });

  it("starts without a transaction or lock when every migration is applied", async () => {
    await getDatabase();

    expect(postgresMocks.poolUnsafe.mock.calls.map(([sql]) => sql)).toEqual(["SELECT version FROM schema_migrations"]);
    expect(postgresMocks.begin).not.toHaveBeenCalled();
  });

  it("fails instead of migrating when the migration state cannot be read", async () => {
    postgresMocks.poolUnsafe.mockRejectedValue(new Error("database unavailable"));

    await expect(getDatabase()).rejects.toThrow("database unavailable");
    expect(postgresMocks.begin).not.toHaveBeenCalled();
  });

  it("locks, applies and registers a pending migration in one transaction", async () => {
    postgresMocks.poolUnsafe.mockResolvedValueOnce(appliedVersions(migrations.slice(0, -1)));

    await getDatabase();

    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "COMMIT"]);
    expect(transactionSql()).toEqual([LOCK_SQL, CREATE_SQL, RECHECK_SQL, ...pendingStatements, INSERT_SQL]);
  });

  it("applies every migration in its own transaction on an empty database", async () => {
    postgresMocks.poolUnsafe.mockRejectedValueOnce(Object.assign(new Error("missing table"), { code: "42P01" }));

    await getDatabase();

    expect(postgresMocks.begin).toHaveBeenCalledTimes(migrations.length);
    expect(transactionSql().filter((sql) => sql === INSERT_SQL)).toHaveLength(migrations.length);
  });

  it("skips a migration that another instance applied before the lock was acquired", async () => {
    postgresMocks.poolUnsafe.mockResolvedValueOnce(appliedVersions(migrations.slice(0, -1)));
    postgresMocks.transactionUnsafe.mockImplementation(async (sql: string) => {
      if (sql === LOCK_SQL) return [{ acquired: true }];
      return sql === RECHECK_SQL ? [{ version: pendingMigration.version }] : [];
    });

    await getDatabase();

    expect(transactionSql()).toEqual([LOCK_SQL, CREATE_SQL, RECHECK_SQL]);
  });

  it("waits outside a transaction until another instance finishes migrating", async () => {
    vi.useFakeTimers();
    try {
      postgresMocks.poolUnsafe.mockResolvedValueOnce(appliedVersions(migrations.slice(0, -1)));
      postgresMocks.transactionUnsafe.mockResolvedValue([{ acquired: false }]);
      const opening = getDatabase();
      await vi.advanceTimersByTimeAsync(300);
      await expect(opening).resolves.toBeDefined();

      expect(transactionSql()).toEqual([LOCK_SQL]);
      expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "COMMIT"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on an occupied migration lock and recovers on the next request", async () => {
    vi.useFakeTimers();
    try {
      postgresMocks.poolUnsafe.mockResolvedValue(appliedVersions(migrations.slice(0, -1)));
      postgresMocks.transactionUnsafe.mockResolvedValue([{ acquired: false }]);
      const failure = expect(getDatabase()).rejects.toThrow("migratieslot bleef bezet");
      await vi.advanceTimersByTimeAsync(21_000);
      await failure;

      expect(transactionSql().every((sql) => sql === LOCK_SQL)).toBe(true);
      postgresMocks.poolUnsafe.mockResolvedValue(appliedVersions(migrations));
      await expect(getDatabase()).resolves.toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rolls back a failed migration without registering it", async () => {
    const failure = new Error("migration statement failed");
    postgresMocks.poolUnsafe.mockResolvedValueOnce(appliedVersions(migrations.slice(0, -1)));
    postgresMocks.transactionUnsafe.mockImplementation(async (sql: string) => {
      if (sql === LOCK_SQL) return [{ acquired: true }];
      if (sql === pendingStatements[0]) throw failure;
      return [];
    });

    await expect(getDatabase()).rejects.toBe(failure);

    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "ROLLBACK"]);
    expect(transactionSql()).not.toContain(INSERT_SQL);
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
    postgresMocks.poolTransactionEvents.length = 0;
    postgresMocks.poolUnsafe.mockClear();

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
    postgresMocks.poolTransactionEvents.length = 0;
    postgresMocks.poolUnsafe.mockClear();

    await expect(database.batch([
      { sql: "UPDATE portfolios SET is_indexed = 1", args: [] },
      { sql: "UPDATE sections SET is_indexed = 1", args: [] },
    ])).rejects.toBe(failure);

    expect(postgresMocks.poolTransactionEvents).toEqual(["BEGIN", "ROLLBACK"]);
    expect(postgresMocks.poolUnsafe).not.toHaveBeenCalled();
  });
});
