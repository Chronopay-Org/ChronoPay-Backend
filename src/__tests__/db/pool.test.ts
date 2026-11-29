// @ts-nocheck
/**
 * Regression suite for src/db/pool.ts.
 *
 * Focus: the failure-handling contracts called out by the issue —
 *  - `closePool()` must surface a `pool.end()` rejection instead of swallowing it
 *  - `initDB()` must wrap connection failures with a deterministic message
 *  - the query wrapper must translate a statement_timeout cancellation (57014)
 *    into a `QueryBudgetExceededError`, and must NOT mislabel other failures
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import type { Pool, PoolClient, QueryResult } from "pg";
import { createTestPool } from "../../../test/postgresFixture.js";
import { _setPoolFactory, _resetPoolFactory, closePool as closeSharedPool, getPool } from "../../db/connection.js";
import { closePool, getPool as getLegacyPool, initDB, query } from "../../db/pool.js";
import { runWithQueryBudget } from "../../db/queryBudgetContext.js";
import { queryBudgetBreaches } from "../../metrics.js";

let pool: Pool;
let recordBudgetBreach: jest.Mock;

beforeEach(() => {
  pool = createTestPool();
  _setPoolFactory(() => pool);
  recordBudgetBreach = jest.fn();
  jest.spyOn(queryBudgetBreaches, "labels").mockReturnValue({ inc: recordBudgetBreach });
});

const poolEnd = () => jest.spyOn(pool, "end") as unknown as jest.Mock;
const poolQuery = () => jest.spyOn(pool, "query") as unknown as jest.Mock;

function ok(rows: unknown[] = []): QueryResult {
  return { rows, rowCount: rows.length, command: "SELECT", oid: 0, fields: [] };
}

afterEach(async () => {
  jest.restoreAllMocks();
  await closeSharedPool();
  _resetPoolFactory();
});

// ─── single pool ownership ───────────────────────────────────────────────────

describe("pool ownership", () => {
  it("exposes the same Pool instance as connection.getPool()", async () => {
    expect(getLegacyPool()).toBe(getPool());
  });

  it("does not throw at import time when no env vars are set", async () => {
    const previousDb = process.env.DATABASE_URL;
    const previousPg = process.env.POSTGRESQL_URL;
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRESQL_URL;

    try {
      await jest.isolateModulesAsync(async () => {
        await expect(import("../../db/pool.js")).resolves.toBeDefined();
      });
    } finally {
      if (previousDb !== undefined) process.env.DATABASE_URL = previousDb;
      if (previousPg !== undefined) process.env.POSTGRESQL_URL = previousPg;
    }
  });
});

// ─── closePool ───────────────────────────────────────────────────────────────

describe("closePool()", () => {
  it("resolves and drains the shared pool exactly once on the normal path", async () => {
    getLegacyPool();
    const end = poolEnd().mockResolvedValue(undefined);

    await expect(closePool()).resolves.toBeUndefined();

    expect(end).toHaveBeenCalledTimes(1);
  });

  it("propagates a pool.end() failure instead of swallowing it", async () => {
    getLegacyPool();
    const failure = new Error("terminating connection due to administrator command");
    const end = poolEnd().mockRejectedValueOnce(failure);

    await expect(closePool()).rejects.toBe(failure);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("logs the shutdown lifecycle outside the test environment", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    poolEnd().mockResolvedValue(undefined);
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";

    try {
      await closePool();
      expect(log).toHaveBeenCalledWith("Closing PostgreSQL connection pool...");
      expect(log).toHaveBeenCalledWith("PostgreSQL connection pool closed.");
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it("stays silent in the test environment", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    poolEnd().mockResolvedValue(undefined);
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";

    try {
      await closePool();
      expect(log).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

// ─── initDB ──────────────────────────────────────────────────────────────────

describe("initDB()", () => {
  it("runs the connectivity probe", async () => {
    const q = poolQuery().mockResolvedValueOnce(ok([{ connected: 1 }]));

    await expect(initDB()).resolves.toBeUndefined();
    expect(q).toHaveBeenCalledWith("SELECT 1 AS connected");
  });

  it("wraps a connection failure with a deterministic, prefixed message", async () => {
    poolQuery().mockRejectedValueOnce(new Error("connection refused"));

    await expect(initDB()).rejects.toThrow(
      "Database connection failed: connection refused",
    );
  });

  it("reports 'Unknown error' when the rejection is not an Error", async () => {
    poolQuery().mockRejectedValueOnce("socket hang up");

    await expect(initDB()).rejects.toThrow(
      "Database connection failed: Unknown error",
    );
  });
});

// ─── query wrapper ───────────────────────────────────────────────────────────

describe("query()", () => {
  it("returns the underlying result and forwards parameters when no budget is active", async () => {
    const result = ok([{ id: 1 }]);
    const q = poolQuery().mockResolvedValueOnce(result);

    await expect(query("SELECT $1 AS id", [1])).resolves.toBe(result);
    expect(q).toHaveBeenCalledWith("SELECT $1 AS id", [1]);
  });

  it("re-throws an unrelated database error unchanged", async () => {
    const boom = new Error('syntax error at or near "SELEC"');
    poolQuery().mockRejectedValueOnce(boom);

    await expect(query("SELEC 1")).rejects.toBe(boom);
  });

  it("translates a 57014 cancellation into a budget-exceeded error and records the breach", async () => {
    const client = {
      query: jest.fn(),
      release: jest.fn(),
    } as unknown as PoolClient;
    const connect = jest.spyOn(pool, "connect").mockResolvedValue(client);
    const q = jest.spyOn(client, "query");
    q.mockResolvedValueOnce(ok()); // BEGIN
    q.mockResolvedValueOnce(ok()); // SET LOCAL statement_timeout
    const cancelled = Object.assign(new Error("canceling statement due to statement timeout"), {
      code: "57014",
    });
    q.mockRejectedValueOnce(cancelled);
    q.mockResolvedValueOnce(ok()); // ROLLBACK

    await runWithQueryBudget(
      { budgetMs: 50, totalSqlTimeMs: 0, route: "/api/v1/checkout", breached: false },
      async () => {
        await expect(query("SELECT pg_sleep(10)")).rejects.toThrow(/Query budget exceeded/);
      },
    );

    expect(recordBudgetBreach).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(q).toHaveBeenCalledWith("SET LOCAL statement_timeout = '50ms'");
    expect(q).toHaveBeenCalledWith("SELECT pg_sleep(10)", undefined);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("does not record a breach for a non-timeout failure even inside a budget", async () => {
    const client = {
      query: jest.fn(),
      release: jest.fn(),
    } as unknown as PoolClient;
    jest.spyOn(pool, "connect").mockResolvedValue(client);
    const q = jest.spyOn(client, "query");
    q.mockResolvedValueOnce(ok()); // BEGIN
    q.mockResolvedValueOnce(ok()); // SET LOCAL statement_timeout
    q.mockRejectedValueOnce(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
    q.mockResolvedValueOnce(ok()); // ROLLBACK

    await runWithQueryBudget(
      { budgetMs: 50, totalSqlTimeMs: 0, route: "/api/v1/checkout", breached: false },
      async () => {
        await expect(query("SELECT 1")).rejects.toThrow("deadlock detected");
      },
    );

    expect(recordBudgetBreach).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("skips SET LOCAL once the budget has already been breached", async () => {
    const q = poolQuery().mockResolvedValueOnce(ok());
    const ctx = { budgetMs: 50, totalSqlTimeMs: 999, route: "/api/v1/checkout", breached: true };

    await runWithQueryBudget(ctx, () => query("SELECT 1"));

    expect(q).toHaveBeenCalledTimes(1);
    expect(q).toHaveBeenCalledWith("SELECT 1", undefined);
  });
});
