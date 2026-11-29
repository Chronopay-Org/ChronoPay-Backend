import { Pool, type PoolConfig } from "pg";

/** Test suites can own and drain a separate pool without touching the app singleton. */
export function createTestPool(config?: PoolConfig): Pool {
  return new Pool(config);
}
