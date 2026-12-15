// /api/db: a small, Supabase-shaped data API over Postgres.
// The browser's src/services/supabase.ts turns supabase.from(...) chains and
// supabase.rpc(...) calls into these requests. Every query runs as the
// signed-in user (row level security), with only known tables, columns and
// operators, and with values always passed as parameters.
import express from 'express';

export const TABLES = new Set([
  'users',
  'celebrity_advisors',
  'custom_advisors',
  'conversations',
  'documents',
  'document_chunks',
  'document_relationships',
  'financial_metrics',
  'document_citations',
  'document_collections',
  'collection_documents',
  'analysis_queries',
  'usage_stats',
  'user_events',
  'analytics_summary',
]);

// Columns the browser may write. Anything else in users (plan, trial dates,
// email) is managed by the server.
const WRITABLE_OVERRIDES = {
  users: new Set(['full_name', 'avatar_url']),
};

const FILTER_OPS = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  like: 'LIKE',
  ilike: 'ILIKE',
};

export const RPCS = {
  find_similar_chunks: {
    query_embedding: 'vector',
    match_threshold: 'float8',
    match_count: 'int4',
    filter_document_ids: 'uuid[]',
  },
  get_document_network: { root_document_id: 'uuid', max_depth: 'int4' },
  compare_financial_metrics: { document_ids_array: 'uuid[]', metric_types_filter: 'text[]' },
};

const IDENT = /^[a-z_][a-z0-9_]*$/;
const q = name => `"${name}"`;

export class ApiError extends Error {
  constructor(message, code = 'bad_request', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// table -> Map(column -> { dataType, udt })
let columnCache = null;
export async function loadColumns(client) {
  if (columnCache) return columnCache;
  const { rows } = await client.query(
    `SELECT table_name, column_name, data_type, udt_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1)`,
    [[...TABLES]]
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.table_name)) map.set(r.table_name, new Map());
    map.get(r.table_name).set(r.column_name, { dataType: r.data_type, udt: r.udt_name });
  }
  columnCache = map;
  return map;
}
export const _setColumnCache = c => (columnCache = c);

// Turn a JS value into a parameter of the right shape for its column.
function encodeValue(col, value) {
  if (value === null || value === undefined) return null;
  if (col.dataType === 'jsonb' || col.dataType === 'json') return JSON.stringify(value);
  if (col.udt === 'vector') {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value) || !value.every(n => typeof n === 'number' && Number.isFinite(n))) {
      throw new ApiError('Embedding must be a list of numbers');
    }
    return `[${value.join(',')}]`;
  }
  return value;
}
const cast = col => (col.udt === 'vector' ? '::vector' : '');

export function buildQuery(req, columns) {
  const { table, op } = req;
  if (!TABLES.has(table)) throw new ApiError(`Unknown table ${table}`);
  const cols = columns.get(table);
  if (!cols) throw new ApiError(`Table ${table} is not available`);
  const col = name => {
    if (typeof name !== 'string' || !IDENT.test(name) || !cols.has(name)) {
      throw new ApiError(`Unknown column ${table}.${name}`);
    }
    return cols.get(name);
  };
  const params = [];
  const param = (c, v) => {
    params.push(encodeValue(c, v));
    return `$${params.length}${cast(c)}`;
  };

  const selectList = spec => {
    if (spec === undefined || spec === null || spec === '' || spec === '*') return '*';
    if (typeof spec !== 'string') throw new ApiError('Bad column list');
    const names = spec.split(',').map(s => s.trim()).filter(Boolean);
    if (names.includes('*')) return '*';
    return names.map(n => (col(n), q(n))).join(', ');
  };

  const condition = f => {
    if (!f || typeof f !== 'object') throw new ApiError('Bad filter');
    const c = col(f.column);
    const name = q(f.column);
    switch (f.op) {
      case 'in': {
        if (!Array.isArray(f.value)) throw new ApiError('in() needs a list');
        if (f.value.length === 0) return 'false';
        params.push(f.value.map(v => encodeValue(c, v)));
        return `${name} = ANY($${params.length})`;
      }
      case 'contains':
        if (c.dataType === 'jsonb') return `${name} @> ${param(c, f.value)}::jsonb`;
        if (!Array.isArray(f.value)) throw new ApiError('contains() needs a list');
        params.push(f.value);
        return `${name} @> $${params.length}`;
      case 'is':
        if (f.value === null) return `${name} IS NULL`;
        if (f.value === true) return `${name} IS TRUE`;
        if (f.value === false) return `${name} IS FALSE`;
        throw new ApiError('is() takes null, true or false');
      default: {
        const sqlOp = FILTER_OPS[f.op];
        if (!sqlOp) throw new ApiError(`Unsupported filter ${f.op}`);
        if (f.value === null) {
          if (f.op === 'eq') return `${name} IS NULL`;
          if (f.op === 'neq') return `${name} IS NOT NULL`;
        }
        return `${name} ${sqlOp} ${param(c, f.value)}`;
      }
    }
  };

  const where = () => {
    const parts = [];
    for (const f of req.filters || []) parts.push(condition(f));
    for (const group of req.or || []) {
      if (!Array.isArray(group) || group.length === 0) throw new ApiError('Bad or() filter');
      parts.push(`(${group.map(condition).join(' OR ')})`);
    }
    return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
  };

  const orderLimit = () => {
    let sql = '';
    const order = req.order || [];
    if (order.length) {
      sql += ' ORDER BY ' + order
        .map(o => {
          col(o.column);
          const dir = o.ascending === false ? 'DESC' : 'ASC';
          const nulls = o.nullsFirst === true ? ' NULLS FIRST' : o.nullsFirst === false ? ' NULLS LAST' : '';
          return `${q(o.column)} ${dir}${nulls}`;
        })
        .join(', ');
    }
    if (req.limit !== undefined && req.limit !== null) {
      const n = Number(req.limit);
      if (!Number.isInteger(n) || n < 0 || n > 10_000) throw new ApiError('Bad limit');
      sql += ` LIMIT ${n}`;
    }
    if (req.offset !== undefined && req.offset !== null) {
      const n = Number(req.offset);
      if (!Number.isInteger(n) || n < 0) throw new ApiError('Bad offset');
      sql += ` OFFSET ${n}`;
    }
    return sql;
  };

  const writable = name => {
    col(name);
    const only = WRITABLE_OVERRIDES[table];
    return !only || only.has(name);
  };
  const returning = () => (req.returning ? ` RETURNING ${selectList(req.returning === true ? '*' : req.returning)}` : '');
  const rowsOf = v => {
    const rows = Array.isArray(v) ? v : [v];
    if (rows.length === 0 || rows.length > 1000) throw new ApiError('Send 1 to 1000 rows');
    for (const r of rows) if (!r || typeof r !== 'object' || Array.isArray(r)) throw new ApiError('Bad row');
    return rows;
  };

  switch (op) {
    case 'select':
      return { sql: `SELECT ${selectList(req.columns)} FROM public.${q(table)}${where()}${orderLimit()}`, params };

    case 'insert':
    case 'upsert': {
      if (WRITABLE_OVERRIDES[table]) throw new ApiError(`${table} rows are created by the server`, 'forbidden', 403);
      const rows = rowsOf(req.values);
      const names = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(n => (col(n), true));
      if (names.length === 0) throw new ApiError('No columns to write');
      const tuples = rows.map(r => `(${names.map(n => (n in r ? param(cols.get(n), r[n]) : 'DEFAULT')).join(', ')})`);
      let sql = `INSERT INTO public.${q(table)} (${names.map(q).join(', ')}) VALUES ${tuples.join(', ')}`;
      if (op === 'upsert') {
        const conflict = (req.onConflict || '').split(',').map(s => s.trim()).filter(Boolean);
        const target = conflict.length ? conflict : ['id'];
        target.forEach(col);
        if (req.ignoreDuplicates) {
          sql += ` ON CONFLICT (${target.map(q).join(', ')}) DO NOTHING`;
        } else {
          const updates = names.filter(n => !target.includes(n));
          sql += updates.length
            ? ` ON CONFLICT (${target.map(q).join(', ')}) DO UPDATE SET ${updates.map(n => `${q(n)} = EXCLUDED.${q(n)}`).join(', ')}`
            : ` ON CONFLICT (${target.map(q).join(', ')}) DO NOTHING`;
        }
      }
      return { sql: sql + returning(), params };
    }

    case 'update': {
      const v = req.values;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError('Bad update');
      const names = Object.keys(v).filter(writable);
      if (names.length === 0) throw new ApiError('No columns to update');
      const sets = names.map(n => `${q(n)} = ${param(cols.get(n), v[n])}`).join(', ');
      const w = where();
      if (!w) throw new ApiError('update() needs a filter');
      return { sql: `UPDATE public.${q(table)} SET ${sets}${w}${returning()}`, params };
    }

    case 'delete': {
      if (WRITABLE_OVERRIDES[table]) throw new ApiError(`${table} rows can't be deleted here`, 'forbidden', 403);
      const w = where();
      if (!w) throw new ApiError('delete() needs a filter');
      return { sql: `DELETE FROM public.${q(table)}${w}${returning()}`, params };
    }

    default:
      throw new ApiError(`Unsupported operation ${op}`);
  }
}

export function buildRpc(name, args = {}) {
  const spec = RPCS[name];
  if (!spec) throw new ApiError(`Unknown function ${name}`);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ApiError('Bad arguments');
  const params = [];
  const parts = [];
  for (const [key, value] of Object.entries(args)) {
    const type = spec[key];
    if (!type) throw new ApiError(`Unknown argument ${key}`);
    if (value === undefined) continue;
    let v = value;
    if (type === 'vector' && Array.isArray(value)) v = `[${value.map(Number).join(',')}]`;
    params.push(v);
    parts.push(`${key} => $${params.length}::${type}`);
  }
  return { sql: `SELECT * FROM public.${name}(${parts.join(', ')})`, params };
}

// Map Postgres errors to Supabase-style error objects the app already handles.
function pgError(err) {
  if (err instanceof ApiError) return { status: err.status, error: { message: err.message, code: err.code } };
  const code = err.code || 'unknown';
  const status = code === '42501' ? 403 : code.startsWith('23') || code.startsWith('22') ? 400 : 500;
  const message = status === 500 ? 'Database error' : err.message;
  if (status === 500) console.error('DB error', code, err.message);
  return { status, error: { message, code, details: err.detail || null } };
}

export function createDbRouter({ withUser, ensureUser }) {
  const router = express.Router();

  router.post('/query', async (req, res) => {
    try {
      await ensureUser(req.user);
      const body = req.body || {};
      const result = await withUser(req.user.uid, async client => {
        const columns = await loadColumns(client);
        const { sql, params } = buildQuery(body, columns);
        return client.query(sql, params);
      });
      const rows = result.rows || [];
      const wantsRows = body.op === 'select' || body.returning;
      if (body.single === 'single' || body.single === 'maybe') {
        if (rows.length > 1) {
          return res.status(406).json({ error: { message: 'More than one row returned', code: 'PGRST116' } });
        }
        if (rows.length === 0 && body.single === 'single') {
          return res.status(406).json({ error: { message: 'No rows returned', code: 'PGRST116' } });
        }
        return res.json({ data: rows[0] || null, count: result.rowCount });
      }
      res.json({ data: wantsRows ? rows : null, count: result.rowCount });
    } catch (err) {
      const { status, error } = pgError(err);
      res.status(status).json({ error });
    }
  });

  router.post('/rpc/:name', async (req, res) => {
    try {
      await ensureUser(req.user);
      const { sql, params } = buildRpc(req.params.name, req.body || {});
      const result = await withUser(req.user.uid, client => client.query(sql, params));
      res.json({ data: result.rows });
    } catch (err) {
      const { status, error } = pgError(err);
      res.status(status).json({ error });
    }
  });

  return router;
}
