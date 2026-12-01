/**
 * SQLite3 data access layer
 * @category sqlite
 * @module sqlite
 */

import { AsyncLocalStorage } from "async_hooks";
import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import { unlink } from "fs/promises";
import { dirname } from "path";

import {
  sqlsanitize,
  mkWhere,
  mkSelectOptions,
} from "@saltcorn/db-common/internal";

import type {
  Value,
  Where,
  SelectOptions,
  Row,
} from "@saltcorn/db-common/internal";

import {
  buildInsertSql,
  mkVal,
  doCount,
  doDeleteWhere,
  doListTables,
  doListUserDefinedTables,
  doListScTables,
  do_add_index,
  do_drop_index,
  slugify,
} from "@saltcorn/db-common/sqlite-commons";

export {
  slugify,
};

type TxContext = {
  txId: number;
  savepoints: number;
  afterCommitCbs: Array<() => Promise<void> | void>;
};

const txStorage = new AsyncLocalStorage<TxContext>();
let txQueue: Promise<any> = Promise.resolve();
let nextTxId = 1;
let activeTxId: number | null = null;
let activeTxDone: Promise<void> | null = null;

const waitForActiveTxIfNotOwner = async (): Promise<void> => {
  while (activeTxId !== null) {
    const ctx = txStorage.getStore();
    if (ctx && ctx.txId === activeTxId) return;
    const done = activeTxDone;
    if (done) await done;
    else break;
  }
};

export const afterCommit = async (
  f: () => Promise<void> | void
): Promise<void> => {
  const ctx = txStorage.getStore();
  if (ctx && ctx.txId === activeTxId) {
    ctx.afterCommitCbs.push(f);
    return;
  }
  await f();
};

export const withTransaction = async (f: Function, onError?: Function) => {
  const existing = txStorage.getStore();
  // True nested transaction inside the same owning async request -> SQLite SAVEPOINT
  if (existing && existing.txId === activeTxId) {
    const spName = `sp_${++existing.savepoints}`;
    const savedCbLen = existing.afterCommitCbs.length;
    let aborted = false;
    let spClosed = false;
    await query(`SAVEPOINT "${spName}"`);
    const rollbackFn = async () => {
      aborted = true;
      existing.afterCommitCbs.length = savedCbLen;
      if (!spClosed) {
        spClosed = true;
        await query(`ROLLBACK TO SAVEPOINT "${spName}"`);
        await query(`RELEASE SAVEPOINT "${spName}"`);
      }
    };
    try {
      const result = await f(rollbackFn);
      if (!aborted && !spClosed) {
        spClosed = true;
        await query(`RELEASE SAVEPOINT "${spName}"`);
      }
      return result;
    } catch (error) {
      existing.afterCommitCbs.length = savedCbLen;
      if (!spClosed) {
        spClosed = true;
        try {
          await query(`ROLLBACK TO SAVEPOINT "${spName}"`);
          await query(`RELEASE SAVEPOINT "${spName}"`);
        } catch {
          // ignore secondary savepoint rollback error
        }
      }
      if (onError) return await onError(error);
      throw error;
    }
  }

  // Outer transaction: serialize across all concurrent requests via txQueue
  const prev = txQueue;
  let releaseQueue!: () => void;
  txQueue = new Promise<void>((res) => {
    releaseQueue = res;
  });
  await prev;

  const txId = nextTxId++;
  let releaseDone!: () => void;
  activeTxDone = new Promise<void>((res) => {
    releaseDone = res;
  });
  activeTxId = txId;

  const ctx: TxContext = { txId, savepoints: 0, afterCommitCbs: [] };
  let committed = false;
  let result: any;
  let handledError = false;
  let errorResult: any;

  try {
    result = await txStorage.run(ctx, async () => {
      let aborted = false;
      let rolledBack = false;
      let began = false;
      const rollbackFn = async () => {
        aborted = true;
        ctx.afterCommitCbs.length = 0;
        if (began && !rolledBack) {
          rolledBack = true;
          await query("ROLLBACK");
        }
      };
      try {
        await query("BEGIN IMMEDIATE");
        began = true;
        const innerResult = await f(rollbackFn);
        if (!aborted && !rolledBack) {
          await query("COMMIT");
          committed = true;
        }
        return innerResult;
      } catch (error) {
        ctx.afterCommitCbs.length = 0;
        if (began && !rolledBack) {
          rolledBack = true;
          try {
            await query("ROLLBACK");
          } catch {
            // ignore secondary rollback errors
          }
        }
        if (onError) {
          handledError = true;
          errorResult = await onError(error);
          return errorResult;
        }
        throw error;
      }
    });
  } finally {
    activeTxId = null;
    activeTxDone = null;
    releaseDone();
    releaseQueue();
  }

  if (committed && ctx.afterCommitCbs.length > 0) {
    for (const cb of ctx.afterCommitCbs) {
      await cb();
    }
  }
  return handledError ? errorResult : result;
};

export const tryCatchInTransaction = async (f: Function, onError: Function) => {
  try {
    return await f();
  } catch (error) {
    return await onError(error);
  }
};

export const openOrUseTransaction = async (f: Function, onError?: Function) => {
  return await withTransaction(f, onError);
};

export const whenTransactionisFree = async (f: Function, onError?: Function) => {
  return await withTransaction(f, onError);
};

let sqliteDatabase: Database | null = null;
let connectObj: any = null;
let current_filepath: string;
let sessionDatabase: Database | null = null;
let sessionFilePath: string | null = null;
let sessionPruneTimer: ReturnType<typeof setInterval> | null = null;
let sharedSessionStore: any = null;

const checkpointAndClose = (db: Database | null): void => {
  if (!db) return;
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // ignore checkpoint error on shutdown/memory db
  }
  try {
    db.close();
  } catch {
    // ignore close error
  }
};

const closeSessionDb = (): void => {
  if (sessionPruneTimer) {
    clearInterval(sessionPruneTimer);
    sessionPruneTimer = null;
  }
  checkpointAndClose(sessionDatabase);
  sessionDatabase = null;
  sessionFilePath = null;
  sharedSessionStore = null;
};

const openBunSqlite = (filepath: string): Database => {
  if (filepath && filepath !== ":memory:") {
    const dir = dirname(filepath);
    if (dir) mkdirSync(dir, { recursive: true });
  }
  const db = new Database(filepath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 10000;");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
};

const normalizeParamValue = (v: any): any => {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof Date) return v.valueOf();
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return v;
  if (typeof v === "object") return JSON.stringify(v);
  return v;
};

const hasMultipleStatements = (sql: string): boolean => {
  // Strip single/double quoted literals and SQL comments before checking for inner semicolons.
  const stripped = sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .trim()
    .replace(/;+$/, "");
  return stripped.includes(";");
};

/**
 * Initializes internals of the sqlite module.
 * It must be called after importing the module.
 * @function
 * @param {any} getConnectObject
 */
export const init = (getConnectObject: () => any): void => {
  if (!sqliteDatabase) {
    connectObj = getConnectObject();
    current_filepath = get_db_filepath();
    sqliteDatabase = openBunSqlite(current_filepath);
  }
};

/**
 * Get sqlite path
 * @function
 * @returns {string|void}
 */
export const get_db_filepath = (): string => {
  if (connectObj.sqlite_path) return connectObj.sqlite_path;
  return "";
};

let log_sql_enabled = false;

/**
 * Control Logging sql statements to console
 * @param {boolean} [val = true] - if true then log sql statements to console
 */
export function set_sql_logging(val: boolean = true): void {
  log_sql_enabled = val;
}

/**
 * Get sql logging state
 * @returns {boolean} if true then sql logging eabled
 */
export function get_sql_logging(): boolean {
  return log_sql_enabled;
}

/**
 * Log SQL statement to console
 * @param {string} sql - SQL statement
 * @param {any} [vs] - any additional parameter
 */
export function sql_log(sql: string, vs?: Value[]) {
  if (log_sql_enabled)
    if (typeof vs === "undefined") console.log(sql);
    else console.log(sql, vs);
}

/**
 * @param {string} sql
 * @param {any} params
 * @returns {Promise<object>}
 */
export async function query(sql: string, params?: any): Promise<any> {
  sql_log(sql, params);
  await waitForActiveTxIfNotOwner();
  if (!sqliteDatabase) {
    throw new Error("The database connection is closed.");
  }
  const trimmed = (sql || "").trim();
  if (!trimmed) {
    return { rows: [] };
  }
  const hasParams =
    params !== undefined &&
    params !== null &&
    !(Array.isArray(params) && params.length === 0);

  if (!hasParams) {
    if (hasMultipleStatements(trimmed)) {
      sqliteDatabase.exec(trimmed);
      return { rows: [] };
    }
    const rows = sqliteDatabase.query(trimmed).all();
    return { rows: Array.isArray(rows) ? rows : [] };
  }

  if (Array.isArray(params)) {
    const normalized = params.map(normalizeParamValue);
    const rows = sqliteDatabase.query(trimmed).all(...normalized);
    return { rows: Array.isArray(rows) ? rows : [] };
  }

  if (typeof params === "object") {
    const normalizedObj: Record<string, any> = {};
    for (const [k, v] of Object.entries(params)) {
      normalizedObj[k] = normalizeParamValue(v);
    }
    const rows = sqliteDatabase.query(trimmed).all(normalizedObj);
    return { rows: Array.isArray(rows) ? rows : [] };
  }

  const rows = sqliteDatabase
    .query(trimmed)
    .all(normalizeParamValue(params));
  return { rows: Array.isArray(rows) ? rows : [] };
}

/**
 * Change connection (close connection and open new connection from connObj)
 * @param {any} connObj - connection object
 * @returns {Promise<void>}
 * @function
 */
export const changeConnection = async (connObj: any): Promise<void> => {
  if (!sqliteDatabase) {
    throw new Error("The database connection is closed.");
  }
  closeSessionDb();
  checkpointAndClose(sqliteDatabase);
  current_filepath = connObj.sqlite_path;
  sqliteDatabase = openBunSqlite(current_filepath);
};

/**
 * start a transaction
 * just an equivalent for the pg function
 */
export const begin = async () => {
  await query(`BEGIN`);
};

/**
 * commit a transaction
 * just an equivalent for the pg function
 */
export const commit = async () => {
  await query(`COMMIT`);
};

/**
 * rollback a
 * just an equivalent for the pg function
 */
export const rollback = async () => {
  await query(`ROLLBACK`);
};

/**
 * Close database connection
 * @returns {Promise<void>}
 * @function
 */
export const close = async (): Promise<void> => {
  closeSessionDb();
  if (!sqliteDatabase) {
    return;
  }
  checkpointAndClose(sqliteDatabase);
  sqliteDatabase = null;
};

/**
 * Execute Select statement
 * @param {string} tbl - table name
 * @param {any} whereObj - where object
 * @param {any} [selectopts = {}] - select options
 * @returns {Promise<*>} return rows
 * @function
 */
export const select = async (
  tbl: string,
  whereObj: Where | undefined,
  selectopts: SelectOptions = {}
): Promise<Row[]> => {
  const { where, values } = mkWhere(whereObj, true);
  let sql;

  // NOT WORKING!! TODO Fix
  if (selectopts.tree_field)
    sql = `WITH RECURSIVE _tree AS (
        SELECT ${
          selectopts.fields
            ? selectopts.fields.map((f) => `p."${f}"`).join(", ")
            : `p.*`
        }, 0 as _level
        ${
          selectopts.orderBy
            ? `, printf('%08d',
            (
                SELECT COUNT(*)
                FROM "${sqlsanitize(tbl)}" r
                WHERE r."${selectopts.tree_field}" IS NULL
                  AND r."${selectopts.orderBy}" > p."${selectopts.orderBy}"
            )
        ) AS sort_path`
            : ""
        } 
        FROM "${sqlsanitize(tbl)}" p
        WHERE p."${selectopts.tree_field}" IS NULL
  
      UNION ALL
  
      SELECT ${
        selectopts.fields
          ? selectopts.fields.map((f) => `c."${f}"`).join(", ")
          : `c.*`
      }, pt._level+1
      ${
        selectopts.orderBy
          ? `, pt.sort_path || '.' ||
        printf('%08d',
            (
                SELECT COUNT(*)
                FROM "${sqlsanitize(tbl)}" s
                WHERE s."${selectopts.tree_field}" = c."${selectopts.tree_field}"
                  AND s."${selectopts.orderBy}" > c."${selectopts.orderBy}"
            )
        )`
          : ""
      } 
      FROM "${sqlsanitize(tbl)}" c
      JOIN _tree pt ON c."${selectopts.tree_field}" = pt.id      
      )
      SELECT ${
        selectopts.fields ? selectopts.fields.join(", ") : `*`
      }, _level FROM _tree ${where} ${mkSelectOptions(
        selectopts.orderBy
          ? { ...selectopts, orderBy: "_sort_path", orderDesc: false }
          : selectopts,
        values,
        false
      )}`;
  else
    sql = `SELECT * FROM "${sqlsanitize(tbl)}" ${where} ${mkSelectOptions(
      selectopts,
      values,
      true
    )}`;
  const tq = await query(sql, values);

  return tq.rows;
};

/**
 *
 * @returns
 */
export const listTables = async () => {
  return await doListTables(query);
};

/**
 *
 * @returns
 */
export const listUserDefinedTables = async () => {
  return await doListUserDefinedTables(query);
};

/**
 *
 * @returns
 */
export const listScTables = async () => {
  return await doListScTables(query);
};

/**
 *
 * @param name
 */
export const dropTable = async (name: string) => {
  await query(`DROP TABLE ${name}`);
};

/**
 *
 * @param tables
 */
export const dropTables = async (tables: string[]) => {
  for (const table of tables) {
    await dropTable(table);
  }
};

// TODO Utility function - needs ti be moved out this module

/**
 * Drop unique constraint
 * @param {string} tbl - table name
 * @param {any} obj - list of column=value pairs
 * @param {string} id - primary key column value
 * @returns {Promise<void>} no results
 * @function
 */
export const update = async (
  tbl: string,
  obj: Row,
  id: string | number
): Promise<void> => {
  const kvs = Object.entries(obj);
  if (kvs.length === 0) return;
  const assigns = kvs.map(([k, v], ix) => `"${sqlsanitize(k)}"=?`).join();
  let valList = kvs.map(([k, v]) => mkVal([k, v]));
  valList.push(id);
  const q = `update "${sqlsanitize(tbl)}" set ${assigns} where id=?`;
  await query(q, valList);
};

export const updateWhere = async (
  tbl: string,
  obj: Row,
  whereObj: Where | undefined
): Promise<void> => {
  const kvs = Object.entries(obj);
  if (kvs.length === 0) return;
  const { where, values } = mkWhere(whereObj, true, kvs.length);
  const assigns = kvs.map(([k, v], ix) => `"${sqlsanitize(k)}"=?`).join();
  let valList = [...kvs.map(([k, v]) => mkVal([k, v])), ...values];
  const q = `update "${sqlsanitize(tbl)}" set ${assigns} ${where}`;
  await query(q, valList);
};
/**
 * Delete rows in table
 * @param {string} tbl - table name
 * @param {any} whereObj - where object
 * @returns {Promise<void>} result of delete execution
 * @function
 */
export const deleteWhere = async (
  tbl: string,
  whereObj: Where | undefined
): Promise<void> => {
  await doDeleteWhere(tbl, whereObj, query);
};

/**
 * Insert rows into table
 * @param {string} tbl - table name
 * @param {any} obj - columns names and data
 * @param {any} [opts = {}] - columns attributes
 * @returns {Promise<string|void>} returns id.
 * @function
 */
export const insert = async (
  tbl: string,
  obj: Row,
  opts: { noid?: boolean; ignoreExisting?: boolean } = {}
): Promise<string | void> => {
  await waitForActiveTxIfNotOwner();
  if (!sqliteDatabase) {
    throw new Error("The database connection is closed.");
  }
  const { sql, valList } = buildInsertSql(tbl, obj, opts);
  sql_log(sql, valList);
  const normalized = (valList || []).map(normalizeParamValue);
  const info = sqliteDatabase.query(sql).run(...normalized);
  if (opts.noid) return;
  if (opts.ignoreExisting && info && Number(info.changes) === 0) {
    return undefined;
  }
  if (info && info.lastInsertRowid !== undefined && info.lastInsertRowid !== null) {
    return Number(info.lastInsertRowid) as any;
  }
  const ids = await query("SELECT last_insert_rowid() as id");
  return ids.rows[0].id;
};

/**
 * Select one record
 * @param {string} tbl - table name
 * @param {any} where - where object
 * @param {any} [selectopts = {}] - select options
 * @throws {Error}
 * @returns {Promise<any>} return first record from sql result
 * @function
 */
export const selectOne = async (
  tbl: string,
  where: Where,
  selectopts: SelectOptions = {}
): Promise<Row> => {
  const rows = await select(tbl, where, { ...selectopts, limit: 1 });
  if (rows.length === 0) {
    const w = mkWhere(where, true);
    throw new Error(`no ${tbl} ${w.where} are ${w.values}`);
  } else return rows[0];
};

/**
 * Select one record or null if no records
 * @param {string} tbl - table name
 * @param {any} where - where object
 * @param {any} [selectopts = {}] - select options
 * @returns {Promise<any>} - null if no record or first record data
 * @function
 */
export const selectMaybeOne = async (
  tbl: string,
  where: Where,
  selectopts: SelectOptions = {}
): Promise<Row | null> => {
  const rows = await select(tbl, where, { ...selectopts, limit: 1 });
  if (rows.length === 0) return null;
  else return rows[0];
};

/**
 * Get count of rows in table
 * @param {string} tbl - table name
 * @param {any} whereObj - where object
 * @returns {Promise<number>} count of tables
 * @function
 */
export const count = async (
  tbl: string,
  whereObj: Where | undefined,
  opts?: SelectOptions
) => {
  if (opts?.limit) return await doCount(tbl, whereObj, query, +opts?.limit);
  else return await doCount(tbl, whereObj, query);
};

/**
 * Get version of PostgreSQL
 * @returns {Promise<string>} returns version
 * @function
 */
export const getVersion = async (): Promise<string> => {
  const sql = `SELECT sqlite_version();`;
  sql_log(sql);
  const tq = await query(sql);
  return tq.rows[0]["sqlite_version()"];
};

/**
 * Reset DB Schema using drop schema and recreate it.
 * Attention! You will lost data after call this function!
 * @returns {Promise<void>} no result
 * @function
 */
export const drop_reset_schema = async (): Promise<void> => {
  if (!sqliteDatabase) {
    throw new Error("The database connection is closed.");
  }
  sqliteDatabase.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${current_filepath}${suffix}`);
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw e;
    }
  }
  sqliteDatabase = openBunSqlite(current_filepath);
};

/**
 * Add unique constraint
 * @param table_name - table name
 * @param field_names - list of columns (members of constraint)
 * @returns no result
 */
export const add_unique_constraint = async (
  table_name: string,
  field_names: string[]
): Promise<void> => {
  await do_add_index(table_name, field_names, query, true, sql_log);
};

/**
 * Drop unique constraint
 * @param table_name - table name
 * @param field_names - list of columns (members of constraint)
 * @returns no results
 */
export const drop_unique_constraint = async (
  table_name: string,
  field_names: string[]
): Promise<void> => {
  await do_drop_index(table_name, field_names, query, true, sql_log);
};

/**
 * Add index
 * @param table_name - table name
 * @param field_name - column name
 * @returns no result
 */
export const add_index = async (
  table_name: string,
  field_name: string
): Promise<void> => {
  await do_add_index(table_name, [field_name], query, false, sql_log);
};

/**
 * Drop index
 * @param table_name - table name
 * @param field_name - column name
 * @returns no results
 */
export const drop_index = async (
  table_name: string,
  field_name: string
): Promise<void> => {
  await do_drop_index(table_name, [field_name], query, false, sql_log);
};

/**
 * SQLite is a single-file database with no schema/tenant-database concept,
 * so tenant namespace creation/deletion is a no-op here.
 */
export const create_tenant_schema = async (
  name: string,
  ifNotExists?: boolean
): Promise<void> => {};
export const drop_tenant_schema = async (name: string): Promise<void> => {};

/**
 * Path of the sqlite file holding express sessions. It sits next to the
 * application database, so that it follows the configured database rather
 * than the process working directory (which changes between invocations, and
 * which parallel test processes share even though their databases differ).
 * @returns {string} path to the session database file
 */
export const get_session_filepath = (): string =>
  current_filepath ? `${current_filepath}-sessions.sqlite` : "sessions.sqlite";

/**
 * Build the express-session Store backed by a local sqlite file.
 *
 * connect-sqlite3 (^0.9.15, but this changed between 0.9.16 and 0.9.17) no
 * longer opens the database itself - it expects `options.db` to already be
 * an open handle with .exec/.get/.all/.run, so we have to open it here.
 * @param {any} session - the express-session module instance the app uses
 * @returns {any} a session.Store instance
 */
export const getExpressSessionStore = (session: any): any => {
  const sessionPath = get_session_filepath();
  if (sharedSessionStore && sessionDatabase && sessionFilePath === sessionPath) {
    return sharedSessionStore;
  }
  closeSessionDb();

  const Store = session.Store;
  if (sessionPath && sessionPath !== ":memory:") {
    const dir = dirname(sessionPath);
    if (dir) mkdirSync(dir, { recursive: true });
  }
  const sdb = new Database(sessionPath, { create: true });
  sdb.exec("PRAGMA journal_mode = WAL;");
  sdb.exec("PRAGMA synchronous = NORMAL;");
  sdb.exec("PRAGMA busy_timeout = 10000;");
  sdb.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expired INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions(expired);
  `);
  sessionDatabase = sdb;
  sessionFilePath = sessionPath;

  const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const getExpireMs = (sess: any): number => {
    if (sess?.cookie?.expires) {
      const ts = new Date(sess.cookie.expires).getTime();
      if (Number.isFinite(ts)) return ts;
    }
    const maxAge = Number(sess?.cookie?.maxAge);
    return Date.now() + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge : DEFAULT_TTL_MS);
  };

  class BunSqliteSessionStore extends Store {
    constructor() {
      super();
      if (sessionPruneTimer) clearInterval(sessionPruneTimer);
      sessionPruneTimer = setInterval(() => {
        try {
          if (sessionDatabase) {
            sessionDatabase
              .query("DELETE FROM sessions WHERE expired <= ?")
              .run(Date.now());
          }
        } catch {
          // ignore prune errors
        }
      }, 15 * 60 * 1000);
      if (typeof (sessionPruneTimer as any).unref === "function") {
        (sessionPruneTimer as any).unref();
      }
    }

    get(sid: string, cb: (err?: any, session?: any) => void) {
      try {
        if (!sessionDatabase) return cb(null, null);
        const row = sessionDatabase
          .query("SELECT sess FROM sessions WHERE sid = ? AND expired > ?")
          .get(sid, Date.now());
        if (!row) return cb(null, null);
        return cb(null, JSON.parse(row.sess));
      } catch (err) {
        return cb(err);
      }
    }

    set(sid: string, sess: any, cb?: (err?: any) => void) {
      try {
        if (!sessionDatabase) return cb && cb(null);
        const expired = getExpireMs(sess);
        sessionDatabase
          .query(
            "INSERT OR REPLACE INTO sessions (sid, sess, expired) VALUES (?, ?, ?)"
          )
          .run(sid, JSON.stringify(sess), expired);
        cb && cb(null);
      } catch (err) {
        cb && cb(err);
      }
    }

    touch(sid: string, sess: any, cb?: (err?: any) => void) {
      try {
        if (!sessionDatabase) return cb && cb(null);
        const expired = getExpireMs(sess);
        sessionDatabase
          .query("UPDATE sessions SET expired = ? WHERE sid = ?")
          .run(expired, sid);
        cb && cb(null);
      } catch (err) {
        cb && cb(err);
      }
    }

    destroy(sid: string, cb?: (err?: any) => void) {
      try {
        if (!sessionDatabase) return cb && cb(null);
        sessionDatabase.query("DELETE FROM sessions WHERE sid = ?").run(sid);
        cb && cb(null);
      } catch (err) {
        cb && cb(err);
      }
    }

    clear(cb?: (err?: any) => void) {
      try {
        if (!sessionDatabase) return cb && cb(null);
        sessionDatabase.query("DELETE FROM sessions").run();
        cb && cb(null);
      } catch (err) {
        cb && cb(err);
      }
    }

    length(cb: (err?: any, count?: number) => void) {
      try {
        if (!sessionDatabase) return cb(null, 0);
        const row = sessionDatabase
          .query("SELECT COUNT(*) as c FROM sessions WHERE expired > ?")
          .get(Date.now());
        cb(null, Number(row?.c || 0));
      } catch (err) {
        cb(err);
      }
    }
  }

  sharedSessionStore = new BunSqliteSessionStore();
  return sharedSessionStore;
};

/**
 * Upsert a row into _sc_config.
 * @param {string} key
 * @param {any} value
 * @returns {Promise<void>} no result
 */
export const upsert_config = async (key: string, value: any): Promise<void> => {
  const sql = `insert into "_sc_config"("key", value) values($key, json($value))
                on conflict ("key") do update set value = json($value)`;
  await query(sql, { $key: key, $value: JSON.stringify({ v: value }) } as any);
};

export const driverName = "sqlite";
export const sql_backend_display_name = "SQLite";
export const array_agg_sql_fn = "json_group_array";
export const serial_pk_sql_type = "integer";
export const json_sql_type = "json";
export const indexable_text_sql_type = "text";
export const timestamp_sql_type = "timestamptz";
export const millis_timestamp_sql_type = "timestamp";
export const supports_search_path = false;

// Backend capability flags (see DbExportsType in db-common/types)
export const supports_multiple_schemas = false;
export const pools_connections = false;
export const supports_for_update = false;
export const supports_row_level_security = false;
export const supports_alter_table = false;
export const supports_non_integer_pk = false;
export const json_read_returns_string = true;
export const json_write_needs_stringify = false;
export const stores_dates_as_text = true;
export const supports_large_bind_lists = false;
export const supports_database_views = false;
export const supports_table_discovery = false;
export const supports_session_pruning = false;
export const supports_agg_order_by = true;
export const coerce_numeric_aggregates_to_string = false;
export const uses_positional_placeholders = true;
export const coerce_read_dates = true;

// SQL-expression builders (see DbExportsType in db-common/types):
// These mirror the Postgres forms: the sync/history SQL paths were only ever
// specialised for MySQL, so non-MySQL engines keep the original Postgres SQL.
export const epochToTimestampSql = (param: string): string =>
  `to_timestamp(${param})`;
export const truncateMillisSql = (expr: string): string =>
  `date_trunc('milliseconds', ${expr})`;
export const castExprToTextSql = (expr: string): string => `${expr}::text`;
export const castBindParamSql = (
  param: string,
  sqlType: "text" | "jsonb"
): string => `${param}::${sqlType}`;

// history-trim SQL fragments (mirror Postgres; only MySQL specialised)
export const timeDiffWithinSql = (
  startExpr: string,
  endExpr: string,
  seconds: number
): string => `${endExpr} - ${startExpr} <= INTERVAL '${seconds} seconds'`;
export const isDistinctFromSql = (a: string, b: string): string =>
  `${a} IS DISTINCT FROM ${b}`;
export const wrapDeleteSubselect = (subquery: string): string => subquery;

// column DDL (mirror Postgres; only MySQL specialised)
export const text_requires_length_for_index = false;
export const setColumnNullabilitySql = (
  qTable: string,
  qCol: string,
  _sqlType: string,
  notNull: boolean
): string =>
  `alter table ${qTable} alter column ${qCol} ${
    notNull ? "set" : "drop"
  } not null;`;
export const alterColumnTypeSql = (
  qTable: string,
  qCol: string,
  newType: string,
  using: string,
  def: string
): string =>
  `alter table ${qTable} alter column ${qCol} TYPE ${newType} ${using} ${def};`;
export const changePkColumnTypeStatements = (
  qTable: string,
  qCol: string,
  newType: string,
  def: string,
  _wasAlreadyPk: boolean
): string[] => [
  `ALTER TABLE ${qTable} drop column ${qCol};`,
  `ALTER TABLE ${qTable} add column ${qCol} ${newType} primary key ${def};`,
];

// foreign-key DDL (mirror Postgres; only MySQL specialised)
export const inline_fk_in_column_type = true;
export const fk_must_be_dropped_before_column = false;
export const fk_deferrable_clause = "";
export const dropForeignKeyIfExists = async (
  qTable: string,
  conName: string
): Promise<void> => {
  await query(`ALTER TABLE ${qTable} drop constraint if exists "${conName}"`);
};
export const replaceForeignKey = async (params: {
  qTable: string;
  oldConName: string;
  newConName: string;
  colName: string;
  qRefTable: string;
  refCol: string;
  onDelete: string;
}): Promise<void> => {
  const { qTable, oldConName, newConName, colName, qRefTable, refCol, onDelete } =
    params;
  await query(
    `ALTER TABLE ${qTable} drop constraint "${oldConName}", add constraint "${newConName}" foreign key ("${colName}") references ${qRefTable}("${refCol}")${onDelete}${fk_deferrable_clause}`
  );
};
export const addColumnWithDefault = async (params: {
  qTable: string;
  colName: string;
  sqlType: string;
  bareType: string;
  required: boolean;
  defaultValue: any;
}): Promise<void> => {
  const { qTable, colName, sqlType, required, defaultValue } = params;
  await query(
    `alter table ${qTable} add column "${sqlsanitize(colName)}" ${sqlType} ${
      required ? `not null default ${JSON.stringify(defaultValue)}` : ""
    }`
  );
};
export const isDuplicateForeignKeyError = (_e: any): boolean => false;

// misc dialect-specific SQL / behaviour (mirror Postgres unless noted)
export const jsonMergeExpr = (colExpr: string, param: string): string =>
  `coalesce(${colExpr}, '{}'::jsonb) || ${param}::jsonb`;
// no array parameters: IN-lists expand to positional placeholders
export const supports_array_param_in = false;
// Delete sessions for a user or tenant from the shared SQLite session store
export const deleteSessionsForUser = async (
  userId?: string,
  tenant?: string
): Promise<void> => {
  if (!sessionDatabase || userId === undefined || userId === null) return;
  try {
    const rows = sessionDatabase
      .query("SELECT sid, sess FROM sessions")
      .all() as Array<{ sid: string; sess: string }>;
    const delStmt = sessionDatabase.query("DELETE FROM sessions WHERE sid = ?");
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.sess);
        const u = parsed?.passport?.user;
        if (
          u &&
          String(u.id) === String(userId) &&
          (!tenant || !u.tenant || u.tenant === tenant)
        ) {
          delStmt.run(row.sid);
        }
      } catch {
        // ignore malformed session row
      }
    }
  } catch {
    // ignore if sessions table unavailable
  }
};
export const deleteSessionsForTenant = async (
  tenant?: string
): Promise<void> => {
  if (!sessionDatabase || !tenant) return;
  try {
    const rows = sessionDatabase
      .query("SELECT sid, sess FROM sessions")
      .all() as Array<{ sid: string; sess: string }>;
    const delStmt = sessionDatabase.query("DELETE FROM sessions WHERE sid = ?");
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.sess);
        if (parsed?.passport?.user?.tenant === tenant) {
          delStmt.run(row.sid);
        }
      } catch {
        // ignore malformed session row
      }
    }
  } catch {
    // ignore if sessions table unavailable
  }
};
export const dropCheckConstraintIfExists = async (
  qTable: string,
  conName: string
): Promise<void> => {
  await query(`alter table ${qTable} drop constraint IF EXISTS "${conName}";`);
};
export const migration_sql_dialect = "sql_sqlite";
export const migration_translates_from_pg = false;
// discovery is unsupported on sqlite (supports_table_discovery=false); values
// below are placeholders so the exports exist.
export const discovery_keys_uppercase = false;
export const discovery_columns_order_by = "";
export const discovery_pk_sql = "";
export const discovery_fk_sql = "";
export const dropPrimaryKey = async (
  schemaPrefix: string,
  tableName: string,
  tenantSchema: string
): Promise<void> => {
  const { rows } = await query(`select constraint_name
from information_schema.table_constraints
where table_schema = '${tenantSchema || "public"}'
      and table_name = '${tableName}'
      and constraint_type = 'PRIMARY KEY';`);
  const cname = rows[0]?.constraint_name;
  await query(
    `alter table ${schemaPrefix}"${tableName}" drop constraint "${cname}"`
  );
};

// Defer FK checks for the remainder of the current transaction.
export const deferForeignKeys = async (client: {
  query: (sql: string) => Promise<any>;
}): Promise<void> => {
  await client.query("PRAGMA defer_foreign_keys = ON");
};

// Pull the offending field name out of a unique-violation error message.
// Handles both node-sqlite3 (`SQLITE_CONSTRAINT: UNIQUE constraint failed: books.author`)
// and bun:sqlite (`UNIQUE constraint failed: books.author`).
export const parseUniqueConstraintError = (
  msg: string,
  tableName: string
): string =>
  msg
    .replace(/^SQLITE_CONSTRAINT(?:_UNIQUE)?:\s*/i, "")
    .replace(`UNIQUE constraint failed: ${tableName}.`, "");

// Canonical key for a multi-field unique constraint, to compare against the
// field name parsed above. sqlite reports `books.author, books.pages`; the
// leading `<table>.` is stripped by parseUniqueConstraintError, so only the
// remaining fields keep the table prefix.
export const uniqueConstraintFieldsKey = (
  fields: string[],
  tableName: string
): string => {
  const [field1, ...rest] = fields;
  return [field1, ...rest.map((fnm) => `${tableName}.${fnm}`)].join(", ");
};

// Translate a postgresql migration to sqlite
export const translateMigrationsFromPostgresql = (sql: string): string =>
  sql
    .replace("id serial primary", "id integer primary")
    .replace("jsonb", "json");
