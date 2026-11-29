import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from "pg";
import { logger } from "../utils/logger.js";
import { slowQueryCounter, slowQueryDuration, queryBudgetBreaches } from "../metrics.js";
import { getQueryBudgetContext } from "./queryBudgetContext.js";
import { QueryBudgetExceededError } from "../errors/AppError.js";

/**
 * Module-level singleton pool. Lazily initialized on first call to getPool().
 * Nulled by closePool() to allow re-creation (important for graceful restarts
 * and test isolation).
 */
let pool: Pool | null = null;
let closingPool: Promise<void> | null = null;

/**
 * Replaceable pool factory. Defaults to creating a real pg.Pool.
 * Tests inject a mock factory via _setPoolFactory() to avoid needing to
 * mock the `pg` module (which is a CommonJS module and harder to mock in ESM).
 *
 * @internal
 */
const defaultPoolFactory: (connectionString: string, config?: PoolConfig) => Pool =
  (connectionString, config) => new Pool({ connectionString, ...config });
let _poolFactory: (connectionString: string, config?: PoolConfig) => Pool = defaultPoolFactory;

/**
 * Replaces the pool factory used by getPool(). For testing only.
 * Always call closePool() before and after to reset the singleton.
 *
 * @internal
 */
export function _setPoolFactory(factory: (connectionString: string, config?: PoolConfig) => Pool): void {
  _poolFactory = factory;
}

/** @internal — restores the default pg.Pool factory after tests. */
export function _resetPoolFactory(): void {
  _poolFactory = defaultPoolFactory;
}

/**
 * Slow-query threshold in milliseconds. Null = disabled.
 * Defaults to SLOW_QUERY_THRESHOLD_MS env var; overridable in tests via _setSlowQueryThreshold().
 */
let _slowQueryThresholdMs: number | null = process.env.SLOW_QUERY_THRESHOLD_MS
  ? Number(process.env.SLOW_QUERY_THRESHOLD_MS)
  : null;

/** @internal — for test injection only */
export function _setSlowQueryThreshold(ms: number | null): void {
  _slowQueryThresholdMs = ms;
}

/** PostgreSQL error code returned when statement_timeout cancels a query. */
const PG_STATEMENT_TIMEOUT_CODE = "57014";

/**
 * Record a budget breach at the connection layer.
 * Called by any query wrapper when a PostgreSQL query_canceled (57014) error
 * is detected while a QueryBudgetContext is active.
 *
 * Idempotent — only records the first breach per request.
 *
 * @internal
 */
export function _recordBudgetBreach(queryText: string, budgetMs: number, route: string): void {
  queryBudgetBreaches.labels(route).inc();
  logger.warn(
    {
      query: queryText,
      budgetMs,
      route,
    },
    "query budget breached — statement_timeout cancelled query",
  );
}

/**
 * Detect whether an error is a PostgreSQL statement_timeout cancellation.
 */
export function isStatementTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === PG_STATEMENT_TIMEOUT_CODE
  );
}

/**
 * Wraps a query execution function with slow-query detection.
 *
 * When the threshold is set and the query duration exceeds it, emits a
 * structured warn log (query text only — no params to avoid leaking PII)
 * and increments the slow-query counter and duration histogram.
 *
 * @param queryText  The SQL query string (logged as-is; never include params here).
 * @param execute    Async function that performs the actual query.
 */
export async function instrumentQuery<T>(
  queryText: string,
  execute: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    return await execute();
  } finally {
    const duration = Date.now() - start;
    if (_slowQueryThresholdMs !== null && duration >= _slowQueryThresholdMs) {
      logger.warn({ query: queryText, durationMs: duration, threshold: _slowQueryThresholdMs }, "slow query detected");
      slowQueryCounter.inc();
      slowQueryDuration.observe(duration);
    }
  }
}

/**
 * Resolve the connection URL from the environment.
 *
 * DATABASE_URL is the canonical variable. POSTGRESQL_URL is accepted as a
 * deprecated alias and logs a warning when used.
 */
function resolveConnectionUrl(): string {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    return databaseUrl;
  }

  const legacyUrl = process.env.POSTGRESQL_URL;
  if (legacyUrl) {
    logger.warn(
      "POSTGRESQL_URL is deprecated; use DATABASE_URL instead.",
    );
    return legacyUrl;
  }

  throw new Error(
    "DATABASE_URL environment variable is not set. " +
      "Set it to a PostgreSQL connection string, e.g. " +
      "postgresql://user:password@localhost:5432/chronopay",
  );
}

function resolvePoolOption(name: string, defaultValue: number, minimum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return defaultValue;

  const value = Number(raw);
  if (Number.isSafeInteger(value) && value >= minimum) return value;

  logger.warn({ value: raw }, `invalid ${name}, ignoring`);
  return defaultValue;
}

/**
 * Returns the shared pg.Pool, creating it on first call.
 *
 * Reads DATABASE_URL (or the deprecated POSTGRESQL_URL alias) from the
 * environment. Throws a descriptive error if the variable is absent rather
 * than letting pg fail silently with a cryptic message.
 */
export function getPool(): Pool {
  if (!pool) {
    const url = resolveConnectionUrl();
    pool = _poolFactory(url, {
      max: resolvePoolOption("DB_POOL_MAX", 20, 1),
      idleTimeoutMillis: resolvePoolOption("DB_POOL_IDLE_TIMEOUT_MS", 30_000, 0),
      connectionTimeoutMillis: resolvePoolOption("DB_POOL_CONNECTION_TIMEOUT_MS", 5_000, 0),
    });

    // Surface idle-client background errors to stderr instead of crashing
    // the process or swallowing them silently.
    pool.on("error", (err: Error) => {
      logger.error({ err }, "unexpected db pool error");
    });
  }

  return pool;
}

/**
 * Drains the pool and nulls the singleton reference.
 * Safe to call even when no pool exists (no-op).
 * Call this during graceful shutdown or between tests to avoid handle leaks.
 */
export async function closePool(): Promise<void> {
  if (closingPool) return closingPool;
  const activePool = pool;
  if (!activePool) return;

  closingPool = Promise.resolve().then(async () => {
    try {
      await activePool.end();
      pool = null;
    } finally {
      closingPool = null;
    }
  });
  return closingPool;
}

/**
 * Validates the initial connection to the database. Throws on failure.
 */
export const initDB = async (): Promise<void> => {
  try {
    const res = await getPool().query("SELECT 1 AS connected");
    if (res.rowCount === 1 && process.env.NODE_ENV !== "test") {
      console.log("Successfully initialized PostgreSQL connection pool.");
    }
  } catch (error) {
    throw new Error(`Database connection failed: ${error instanceof Error ? error.message : "Unknown error"}`);
  }
};

/**
 * Query wrapper with per-request statement_timeout budget enforcement.
 *
 * When an active QueryBudgetContext exists (set by the query-budget
 * middleware), this wrapper:
 *
 * 1. Runs `SET LOCAL statement_timeout = '<budget>ms'` and the actual query
 *    on the same client inside a transaction so PostgreSQL cancels any
 *    statement that exceeds the budget.
 * 2. Accumulates wall-clock SQL time into the budget context.
 * 3. Detects PostgreSQL error code `57014` (query_canceled) and marks the
 *    budget as breached.
 *
 * When no budget context is active (e.g. background jobs, health checks),
 * this behaves identically to the original `pool.query`.
 */
export async function query<Row extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<QueryResult<Row>> {
  const ctx = getQueryBudgetContext();
  const start = Date.now();
  let client: PoolClient | undefined;
  let transactionStarted = false;
  let transactionCommitted = false;

  try {
    let res: QueryResult<Row>;

    if (ctx && !ctx.breached) {
      if (!Number.isSafeInteger(ctx.budgetMs) || ctx.budgetMs <= 0) {
        throw new RangeError("Query budget must be a positive integer");
      }

      client = await getPool().connect();
      await client.query("BEGIN");
      transactionStarted = true;
      await client.query(`SET LOCAL statement_timeout = '${ctx.budgetMs}ms'`);
      res = await client.query<Row>(text, params);
      await client.query("COMMIT");
      transactionCommitted = true;
    } else {
      res = await getPool().query<Row>(text, params);
    }

    const duration = Date.now() - start;

    if (process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "production") {
      console.log(`Executed query in ${duration}ms`, { text, rows: res.rowCount });
    }

    // Accumulate SQL time into the budget context
    if (ctx) {
      ctx.totalSqlTimeMs += duration;
    }

    return res;
  } catch (error) {
    const duration = Date.now() - start;

    // Accumulate failed-query time too — the server spent time on it
    if (ctx) {
      ctx.totalSqlTimeMs += duration;
    }

    // Detect budget breach — re-throw as typed error
    if (ctx && !ctx.breached && isStatementTimeoutError(error)) {
      ctx.breached = true;
      _recordBudgetBreach(text.substring(0, 200), ctx.budgetMs, ctx.route);
      throw new QueryBudgetExceededError(
        `Query budget exceeded: statement took longer than ${ctx.budgetMs}ms`,
        { budgetMs: ctx.budgetMs, route: ctx.route, query: text.substring(0, 200) },
      );
    }

    if (process.env.NODE_ENV !== "test") {
      console.error("Database query failed", {
        text,
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
    throw error;
  } finally {
    if (client) {
      if (transactionStarted && !transactionCommitted) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          console.error("Database query rollback failed", {
            message: rollbackError instanceof Error ? rollbackError.message : "Unknown error",
          });
        }
      }
      client.release();
    }
  }
}

/** Applies the active request timeout to an already-open transaction. */
export async function applyTransactionQueryBudget(client: PoolClient): Promise<void> {
  const ctx = getQueryBudgetContext();
  const ms = ctx?.budgetMs;
  if (ctx && !ctx.breached && typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0) {
    await client.query("SELECT set_config('statement_timeout', $1, true)", [String(ms)]);
  }
}

/** Records a transaction timeout once for the active request. */
export function recordTransactionBudgetBreach(error: unknown): void {
  const ctx = getQueryBudgetContext();
  if (ctx && !ctx.breached && isStatementTimeoutError(error)) {
    ctx.breached = true;
    _recordBudgetBreach("(transaction)", ctx.budgetMs, ctx.route);
  }
}

/**
 * Executes `fn` inside a database transaction with per-request statement_timeout.
 *
 * When an active QueryBudgetContext exists (set by the query-budget middleware),
 * the transaction client calls `set_config('statement_timeout', ...)` after
 * BEGIN so that all statements within the transaction respect the budget.
 *
 * Acquires a client from the pool, issues BEGIN, and invokes `fn`. On success,
 * COMMIT is issued and the result is returned. On any error thrown by `fn`,
 * ROLLBACK is attempted (failure to roll back is logged but does not mask
 * the original error), the client is released, and the original error is re-thrown.
 *
 * The client is always released in a finally block regardless of outcome.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await applyTransactionQueryBudget(client);

    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (originalErr) {
    recordTransactionBudgetBreach(originalErr);
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      // Log but do not mask — the caller needs to see the original failure.
      logger.error({ err: rollbackErr }, "db ROLLBACK failed");
    }
    throw originalErr;
  } finally {
    client.release();
  }
}
