import { createClient, type InValue } from "@libsql/client";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

import { migrations } from "@/lib/database-migrations";

export interface InStatement {
  sql: string;
  args?: InValue[];
}

export type DatabaseRow = Record<string, unknown>;

export interface QueryResult {
  rows: DatabaseRow[];
}

export interface DatabaseClient {
  execute(statement: string | InStatement): Promise<QueryResult>;
  batch(statements: InStatement[]): Promise<void>;
  guardedBatch(guard: InStatement, statements: InStatement[]): Promise<boolean>;
  transaction?<T>(work: (transaction: Pick<DatabaseClient, "execute">) => Promise<T>): Promise<T>;
}

let clientPromise: Promise<DatabaseClient> | undefined;
let localClient: ReturnType<typeof createClient> | undefined;
// Differs from the former session lock id, so a session lock leaked by an older version cannot block migrations.
const POSTGRES_MIGRATION_LOCK_ID = "741824936502";
const POSTGRES_MIGRATION_LOCK_TIMEOUT_MS = 20_000;
const POSTGRES_MIGRATION_LOCK_RETRY_MS = 250;
const POSTGRES_UNDEFINED_TABLE = "42P01";
const CREATE_SCHEMA_MIGRATIONS_SQL = "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)";

export function getDatabase(): Promise<DatabaseClient> {
  if (!clientPromise) {
    const initialization = createDatabaseClient();
    clientPromise = initialization;
    void initialization.catch(() => {
      if (clientPromise === initialization) clientPromise = undefined;
    });
  }
  return clientPromise;
}

async function createDatabaseClient(): Promise<DatabaseClient> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const configurationProblem = getDatabaseConfigurationProblem();
  if (configurationProblem) throw new Error(configurationProblem);
  const isPostgres = databaseUrl?.startsWith("postgres://") || databaseUrl?.startsWith("postgresql://");
  const client = isPostgres
    ? createPostgresClient(databaseUrl!)
    : await createLibsqlClient(databaseUrl);

  await runMigrations(client, Boolean(isPostgres));
  return client;
}

export function getDatabaseConfigurationProblem(environment: NodeJS.ProcessEnv = process.env): string | null {
  if (environment.NODE_ENV !== "production") return null;
  const databaseUrl = environment.DATABASE_URL?.trim();
  if (!databaseUrl) return "DATABASE_URL ontbreekt; productie gebruikt nooit een lokale databasefile.";
  if (!databaseUrl.startsWith("postgres://") && !databaseUrl.startsWith("postgresql://")) {
    return "DATABASE_URL moet in productie naar PostgreSQL verwijzen.";
  }
  return null;
}

async function createLibsqlClient(databaseUrl?: string): Promise<DatabaseClient> {
  const configuredUrl = databaseUrl || process.env.TURSO_DATABASE_URL?.trim();
  const url = configuredUrl || await localDatabaseUrl();
  const client = createClient({
    url,
    authToken: process.env.DATABASE_AUTH_TOKEN?.trim() || process.env.TURSO_AUTH_TOKEN?.trim(),
  });
  localClient = client;

  return {
    async execute(statement) {
      const query = normaliseStatement(statement);
      const result = await client.execute({ sql: query.sql, args: query.args ?? [] });
      return { rows: result.rows as DatabaseRow[] };
    },
    async batch(statements) {
      if (statements.length === 0) return;
      await client.batch(statements.map((statement) => ({ sql: statement.sql, args: statement.args ?? [] })), "write");
    },
    async guardedBatch(guard, statements) {
      const transaction = await client.transaction("write");
      try {
        const result = await transaction.execute({ sql: guard.sql, args: guard.args ?? [] });
        if (result.rows.length === 0) {
          await transaction.rollback();
          return false;
        }
        if (statements.length > 0) {
          await transaction.batch(statements.map((statement) => ({ sql: statement.sql, args: statement.args ?? [] })));
        }
        await transaction.commit();
        return true;
      } catch (error) {
        if (!transaction.closed) await transaction.rollback();
        throw error;
      } finally {
        transaction.close();
      }
    },
  };
}

function createPostgresClient(connectionString: string): DatabaseClient {
  const client = postgres(connectionString, {
    max: 1,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,
  });

  const runTransaction: PostgresTransactionRunner = async (work) => {
    const wrapped = await client.begin(async (transaction) => ({ result: await work(transaction) }));
    return wrapped.result;
  };
  return {
    ...createPostgresQueryClient(client, runTransaction),
    transaction: (work) => runTransaction((transaction) =>
      work({ execute: (statement) => executePostgresStatement(transaction, statement) })),
  };
}

type PostgresQueryExecutor = Pick<ReturnType<typeof postgres>, "unsafe">;
type PostgresTransactionRunner = <T>(work: (transaction: PostgresQueryExecutor) => Promise<T>) => Promise<T>;

function createPostgresQueryClient(client: PostgresQueryExecutor, runTransaction: PostgresTransactionRunner): DatabaseClient {
  return {
    execute: (statement) => executePostgresStatement(client, statement),
    async batch(statements) {
      if (statements.length === 0) return;
      await runTransaction(async (transaction) => {
        for (const statement of statements) {
          await transaction.unsafe(toPostgresParameters(statement.sql), (statement.args ?? []) as never[]);
        }
      });
    },
    async guardedBatch(guard, statements) {
      return runTransaction(async (transaction) => {
        const rows = await transaction.unsafe(toPostgresParameters(guard.sql), (guard.args ?? []) as never[]);
        if (rows.length === 0) return false;
        for (const statement of statements) {
          await transaction.unsafe(toPostgresParameters(statement.sql), (statement.args ?? []) as never[]);
        }
        return true;
      });
    },
  };
}

async function executePostgresStatement(client: PostgresQueryExecutor, statement: string | InStatement): Promise<QueryResult> {
  const query = normaliseStatement(statement);
  const rows = await client.unsafe(toPostgresParameters(query.sql), (query.args ?? []) as never[]);
  return { rows: rows as unknown as DatabaseRow[] };
}

function normaliseStatement(statement: string | InStatement): InStatement {
  return typeof statement === "string" ? { sql: statement, args: [] } : statement;
}

function toPostgresParameters(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

async function localDatabaseUrl(): Promise<string> {
  const databasePath = process.env.PORTFOLIO_DATABASE_PATH
    ? path.resolve(process.env.PORTFOLIO_DATABASE_PATH)
    : path.join(process.cwd(), ".data", "portfolio.db");
  await mkdir(path.dirname(databasePath), { recursive: true });
  return `file:${databasePath.replace(/\\/g, "/")}`;
}

async function runMigrations(database: DatabaseClient, isPostgres: boolean): Promise<void> {
  if (isPostgres) await applyPostgresMigrations(database);
  else await applySqliteMigrations(database);
}

async function applyPostgresMigrations(database: DatabaseClient): Promise<void> {
  let knownVersions = await readAppliedPostgresVersions(database);
  for (const migration of migrations) {
    const deadline = Date.now() + POSTGRES_MIGRATION_LOCK_TIMEOUT_MS;
    while (!knownVersions.has(migration.version)) {
      if (await tryApplyPostgresMigration(database, migration)) {
        knownVersions.add(migration.version);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("De databasemigraties konden niet starten: het migratieslot bleef bezet.");
      }
      await new Promise((resolve) => setTimeout(resolve, POSTGRES_MIGRATION_LOCK_RETRY_MS));
      knownVersions = await readAppliedPostgresVersions(database);
    }
  }
}

async function readAppliedPostgresVersions(database: DatabaseClient): Promise<Set<string>> {
  try {
    const applied = await database.execute("SELECT version FROM schema_migrations");
    return new Set(applied.rows.map((row) => String(row.version)));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === POSTGRES_UNDEFINED_TABLE) return new Set();
    throw error;
  }
}

// The lock belongs to the migration's own transaction. A transaction pooler keeps that on one
// connection and PostgreSQL releases the lock on commit or rollback, so it can never leak.
// Returns false when another instance is migrating.
async function tryApplyPostgresMigration(database: DatabaseClient, migration: (typeof migrations)[number]): Promise<boolean> {
  if (!database.transaction) throw new Error("De PostgreSQL-adapter ondersteunt geen migratietransacties.");
  try {
    return await database.transaction(async (transaction) => {
      const lock = await transaction.execute(`SELECT pg_try_advisory_xact_lock(${POSTGRES_MIGRATION_LOCK_ID}) AS acquired`);
      if (lock.rows[0]?.acquired !== true) return false;
      await transaction.execute(CREATE_SCHEMA_MIGRATIONS_SQL);
      const applied = await transaction.execute({ sql: "SELECT version FROM schema_migrations WHERE version = ?", args: [migration.version] });
      if (applied.rows.length > 0) return true;
      await assertNoMigrationConflicts(transaction, migration);
      for (const sql of migration.postgresStatements ?? migration.statements) await transaction.execute(sql);
      await transaction.execute(registerMigration(migration.version));
      return true;
    });
  } catch (error) {
    await assertNoMigrationConflicts(database, migration);
    throw error;
  }
}

function registerMigration(version: string): InStatement {
  return { sql: "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", args: [version, new Date().toISOString()] };
}

async function applySqliteMigrations(database: DatabaseClient): Promise<void> {
  await database.execute(CREATE_SCHEMA_MIGRATIONS_SQL);
  const applied = await database.execute("SELECT version FROM schema_migrations");
  const knownVersions = new Set(applied.rows.map((row) => String(row.version)));

  for (const migration of migrations) {
    if (knownVersions.has(migration.version)) continue;
    await assertNoMigrationConflicts(database, migration);
    try {
      if (migration.sqliteForeignKeysDisabled) await database.execute("PRAGMA foreign_keys = OFF");
      await database.batch([
        ...migration.statements.map((sql) => ({ sql, args: [] })),
        registerMigration(migration.version),
      ]);
    } catch (error) {
      await assertNoMigrationConflicts(database, migration);
      throw error;
    } finally {
      if (migration.sqliteForeignKeysDisabled) await database.execute("PRAGMA foreign_keys = ON");
    }
    if (migration.sqliteForeignKeysDisabled) {
      const violations = await database.execute("PRAGMA foreign_key_check");
      if (violations.rows.length > 0) throw new Error(`Migratie ${migration.version} heeft ongeldige foreign keys achtergelaten: ${JSON.stringify(violations.rows)}.`);
    }
  }
}

async function assertNoMigrationConflicts(database: Pick<DatabaseClient, "execute">, migration: (typeof migrations)[number]): Promise<void> {
  if (!migration.conflictCheck) return;
  const result = await database.execute(migration.conflictCheck.sql);
  if (result.rows.length === 0) return;
  const conflicts = result.rows.map((row) => String(row.conflict)).join("; ");
  throw new Error(`${migration.conflictCheck.message} ${conflicts}`);
}

export async function executeBatch(statements: InStatement[]): Promise<void> {
  await (await getDatabase()).batch(statements);
}

export async function executeGuardedBatch(guard: InStatement, statements: InStatement[]): Promise<boolean> {
  return (await getDatabase()).guardedBatch(guard, statements);
}

export function resetDatabaseForTests() {
  localClient?.close();
  localClient = undefined;
  clientPromise = undefined;
}
