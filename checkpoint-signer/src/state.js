import pg from "pg";
import {
  CLOCK_COLUMNS,
  SYSTEM_TABLES,
  orderBySql,
  quoteIdent,
  storageTier,
  tableDigest,
} from "./checkpoint.js";

const { Client } = pg;

const INT8 = 20;
pg.types.setTypeParser(INT8, (value) => value);

export function createClient(connectionString) {
  return new Client({ connectionString });
}

export async function readDatabaseSizeBytes(client) {
  const { rows } = await client.query("SELECT pg_database_size(current_database()) AS bytes");
  return rows[0].bytes;
}

export async function readCursor(client, expectedModuleHash) {
  const { rows } = await client.query(
    `SELECT id, cursor, block_num, block_id
       FROM cursors
      WHERE block_num IS NOT NULL AND block_id IS NOT NULL
      ORDER BY block_num DESC`,
  );
  if (rows.length === 0) return null;
  if (expectedModuleHash) {
    const match = rows.find((row) => row.id === expectedModuleHash);
    if (match) return { ...match, module_hash_match: true };
  }
  return { ...rows[0], module_hash_match: expectedModuleHash ? false : null };
}

async function domainTables(client) {
  const { rows } = await client.query(
    `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname`,
  );
  return rows.map((row) => row.name).filter((name) => !SYSTEM_TABLES.includes(name));
}

async function digestColumns(client, table) {
  const { rows } = await client.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((row) => row.column_name).filter((name) => !CLOCK_COLUMNS.includes(name));
}

async function primaryKey(client, table) {
  const { rows } = await client.query(
    `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
        AND tc.table_name = kcu.table_name
      WHERE tc.table_schema = 'public'
        AND tc.table_name = $1
        AND tc.constraint_type = 'PRIMARY KEY'
      ORDER BY kcu.ordinal_position`,
    [table],
  );
  return rows.map((row) => row.column_name);
}

export async function digestTable(client, table) {
  const columns = await digestColumns(client, table);
  const pk = await primaryKey(client, table);
  if (columns.length === 0) throw new Error(`${table} has no digest columns`);
  const selectList = columns.map(quoteIdent).join(", ");
  const sql = `SELECT ${selectList} FROM ${quoteIdent(table)} ORDER BY ${orderBySql(pk)}`;
  const { rows } = await client.query(sql);
  const values = rows.map((row) => columns.map((column) => row[column]));
  return {
    digest: tableDigest(columns, values),
    columns,
    primary_key: pk,
    row_count: rows.length,
  };
}

export async function digestDomainTables(client) {
  const tables = await domainTables(client);
  const digests = {};
  const meta = {};
  for (const table of tables) {
    const result = await digestTable(client, table);
    digests[table] = result.digest;
    meta[table] = {
      columns: result.columns,
      primary_key: result.primary_key,
      row_count: result.row_count,
    };
  }
  return { digests, meta };
}

export function healthBody({ cursor, sizeBytes, capMb, warnRatio, expectedModuleHash, finalityMode, error }) {
  const tier = storageTier(sizeBytes ?? 0, capMb, warnRatio);
  const body = {
    status: error ? "error" : cursor ? "ok" : "syncing",
    slot: cursor ? Number(cursor.block_num) : null,
    block_num: cursor ? String(cursor.block_num) : null,
    block_id: cursor ? cursor.block_id : null,
    module_hash: cursor ? cursor.id : null,
    expected_module_hash: expectedModuleHash || null,
    module_hash_match: cursor ? cursor.module_hash_match : null,
    finality_mode: finalityMode,
    ...tier,
  };
  if (error) body.error = error;
  return body;
}
