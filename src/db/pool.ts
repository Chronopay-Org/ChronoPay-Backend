import { closePool as closeSharedPool } from "./connection.js";

/** Compatibility exports for callers migrating to the shared connection module. */
export { getPool, initDB, query } from "./connection.js";

export async function closePool(): Promise<void> {
  if (process.env.NODE_ENV !== "test") {
    console.log("Closing PostgreSQL connection pool...");
  }
  await closeSharedPool();
  if (process.env.NODE_ENV !== "test") {
    console.log("PostgreSQL connection pool closed.");
  }
}
