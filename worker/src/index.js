/**
 * FlexPack Project Manager — Cloudflare Worker API
 *
 * Bridges the original Supabase query-builder shape (used by index.html)
 * onto D1 (SQLite) + R2 (photo storage).
 *
 * Routes:
 *   POST /api/data/:table/select   {cols, filters, order, limit, head, single}
 *   POST /api/data/:table/insert   {records: [...]}
 *   POST /api/data/:table/update   {filters, updates}
 *   POST /api/data/:table/delete   {filters}
 *   POST /api/storage/:bucket      (raw body = file, headers: x-file-name, x-content-type)
 *   GET  /api/storage/:bucket/*key (serves the object from R2)
 *   GET  /api/health
 */

const TABLES = new Set(['users', 'projects', 'tasks', 'daily_reports', 'photos']);

// Columns allowed as JOIN targets (relation name -> foreign key column on this table)
const RELATIONS = {
  tasks: { projects: 'project_id' },
  daily_reports: { projects: 'project_id' },
  photos: { projects: 'project_id' },
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,x-file-name,x-content-type',
  'Access-Control-Max-Age': '86400',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

function err(message, status = 400) {
  return json({ error: { message } }, status);
}

/** Identifiers: only allow [A-Za-z_][A-Za-z0-9_]* to make string interpolation safe. */
function ident(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid identifier: ${name}`);
  }
  return name;
}

/**
 * Parse a Supabase-ish select string.
 *   "*"                          -> all columns of base table
 *   "id, name"                   -> listed columns
 *   "*, projects(name)"          -> base cols + LEFT JOIN projects -> nested {name}
 *   "id, is_complete, projects!inner(created_by)"
 *                                -> base cols + INNER JOIN projects -> nested {created_by}
 * Returns { baseCols: string[]|'*', joins: [{table, inner, cols: string[] }] }
 */
function parseSelect(select) {
  const src = (select || '*').trim();
  const joins = [];
  const baseCols = [];

  // Extract relations: name(!inner)?(col, col, ...)
  const relRe = /([A-Za-z_][A-Za-z0-9_]*)\s*(!inner)?\s*\(([^)]*)\)/g;
  let m;
  while ((m = relRe.exec(src)) !== null) {
    joins.push({
      table: m[1],
      inner: Boolean(m[2]),
      cols: m[3].split(',').map((s) => s.trim()).filter(Boolean),
    });
  }

  // Strip relation expressions, then split the rest on commas
  const rest = src.replace(relRe, '').replace(/,+/g, ',');
  for (const part of rest.split(',')) {
    const c = part.trim();
    if (c === '*') baseCols.push('*');
    else if (c) baseCols.push(c);
  }

  return {
    baseCols: baseCols.length ? baseCols : ['*'],
    joins,
  };
}

/** Build the FROM / JOIN clause for a select. */
function buildFrom(table, parsed) {
  let sql = `FROM ${ident(table)} AS t0`;
  const joinMeta = [];

  parsed.joins.forEach((j, i) => {
    const rels = RELATIONS[table];
    if (!rels || !rels[j.table]) {
      throw new Error(`Unknown relation ${j.table} on ${table}`);
    }
    const fk = rels[j.table];
    const alias = `t${i + 1}`;
    const kw = j.inner ? 'INNER JOIN' : 'LEFT JOIN';
    sql += ` ${kw} ${ident(j.table)} AS ${alias} ON ${alias}.id = t0.${ident(fk)}`;
    joinMeta.push({ alias, table: j.table, cols: j.cols });
  });

  return { sql, joinMeta };
}

/** Build SELECT column list: t0 cols + joined nested columns. */
function buildColumns(table, parsed, joinMeta) {
  const base = parsed.baseCols.includes('*')
    ? `t0.*`
    : parsed.baseCols.map((c) => `t0.${ident(c.split('.')[0])}`).join(', ');

  const parts = [base];
  joinMeta.forEach((jm, i) => {
    const cols = jm.cols.length ? jm.cols : ['id', 'name'];
    cols.forEach((c) => {
      parts.push(`${jm.alias}.${ident(c)} AS __join${i}__${c}`);
    });
  });

  return parts.join(', ');
}

/** Reshape flat rows into nested objects like supabase-js returns. */
function reshape(rows, table, parsed, joinMeta) {
  if (!joinMeta.length) {
    // Normalize SQLite integer booleans for is_complete
    return rows.map((r) => (table === 'tasks' ? { ...r, is_complete: Boolean(r.is_complete) } : r));
  }

  return rows.map((flat) => {
    const out = {};
    let baseHasData = true;

    for (const k of Object.keys(flat)) {
      if (!k.startsWith('__join')) out[k] = flat[k];
    }
    if (table === 'tasks') {
      out.is_complete = Boolean(out.is_complete);
      if (out.is_complete === null || out.is_complete === undefined) baseHasData = false;
    }

    joinMeta.forEach((jm, i) => {
      const nested = {};
      let found = false;
      for (const c of jm.cols.length ? jm.cols : ['id', 'name']) {
        const v = flat[`__join${i}__${c}`];
        if (v !== null && v !== undefined) found = true;
        nested[c] = v;
      }

      if (parsed.joins[i].inner) {
        // INNER JOIN: only keep if relation actually resolved
        if (found) out[jm.table] = nested;
        else baseHasData = false;
      } else {
        // LEFT JOIN: supabase returns null when no relation row
        out[jm.table] = found ? nested : null;
      }
    });

    return baseHasData ? out : { __dropped: true };
  }).filter((r) => !r.__dropped);
}

/**
 * Turn filters [{col, val}] into a WHERE clause.
 * Handles both "table.col" (already-joined relation filter) and plain "col".
 * Also translates `projects.created_by` into the join alias so
 *   `.eq('projects.created_by', username)` works like supabase.
 */
function buildWhere(table, filters, joinMeta, params) {
  if (!filters || filters.length === 0) return { sql: '', values: params };

  const clauses = [];
  const values = [...params];

  for (const f of filters) {
    const { col, val } = f;
    const parts = String(col).split('.');

    if (parts.length === 2) {
      const [rel, relCol] = parts;
      const idx = joinMeta.findIndex((jm) => jm.table === rel);
      if (idx === -1) {
        throw new Error(`Filter on relation "${rel}" but it is not joined in the select`);
      }
      const alias = joinMeta[idx].alias;
      clauses.push(`${alias}.${ident(relCol)} = ?`);
      values.push(val);
    } else {
      clauses.push(`t0.${ident(parts[0])} = ?`);
      values.push(val);
    }
  }

  return { sql: ` WHERE ${clauses.join(' AND ')}`, values };
}

async function handleSelect(env, table, body) {
  const parsed = parseSelect(body.cols || body.select || '*');
  const { sql: fromSql, joinMeta } = buildFrom(table, parsed);

  const { sql: whereSql, values } = buildWhere(
    table,
    body.filters || [],
    joinMeta,
    []
  );

  // --- count / head mode: SELECT COUNT(*) ---
  if (body.head || (body.count && body.count !== 'exact') === false && body.count === 'exact') {
    // handled below; but supabase `head:true` means: return only count, no rows
  }

  if (body.head) {
    const sql = `SELECT COUNT(*) AS cnt ${fromSql}${whereSql}`;
    const row = await env.DB.prepare(sql).bind(...values).first();
    return json({ data: null, count: row ? row.cnt : 0, error: null });
  }

  const colsSql = buildColumns(table, parsed, joinMeta);
  let sql = `SELECT ${colsSql} ${fromSql}${whereSql}`;

  if (body.order && body.order.by) {
    const asc = body.order.asc !== false;
    sql += ` ORDER BY t0.${ident(body.order.by)} ${asc ? 'ASC' : 'DESC'}`;
  }

  if (body.limit) {
    sql += ` LIMIT ${Number(body.limit) | 0}`;
  }

  const res = await env.DB.prepare(sql).bind(...values).all();
  let rows = reshape(res.results || [], table, parsed, joinMeta);

  if (body.single) {
    if (rows.length !== 1) {
      return json({
        data: null,
        error: { message: rows.length === 0 ? 'No rows found' : 'Multiple rows found' },
      });
    }
    return json({ data: rows[0], error: null });
  }

  return json({
    data: rows,
    count: body.count === 'exact' ? rows.length : null,
    error: null,
  });
}

async function handleInsert(env, table, body) {
  const records = Array.isArray(body.records) ? body.records : [body.records];
  if (!records.length) return json({ data: [], error: null });

  const inserted = [];
  for (const rec of records) {
    const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
    const cols = keys.map(ident).join(', ');
    const placeholders = keys.map(() => '?').join(', ');
    const vals = keys.map((k) => normalizeValue(rec[k]));

    const sql = `INSERT INTO ${ident(table)} (${cols}) VALUES (${placeholders})`;
    const stmt = env.DB.prepare(sql).bind(...vals);
    const res = await stmt.run();

    // Return the row we just inserted
    const newId = res.meta && res.meta.last_row_id ? res.meta.last_row_id : null;
    if (newId) {
      const row = await env.DB.prepare(`SELECT * FROM ${ident(table)} WHERE id = ?`)
        .bind(newId)
        .first();
      if (row) inserted.push(normalizeRow(table, row));
    }
  }

  return json({ data: inserted, error: null });
}

async function handleUpdate(env, table, body) {
  const updates = body.updates || {};
  const keys = Object.keys(updates).filter((k) => updates[k] !== undefined);
  if (!keys.length) return json({ data: [], error: null });

  const sets = keys.map((k) => `${ident(k)} = ?`).join(', ');
  const setVals = keys.map((k) => normalizeValue(updates[k]));

  const where = [];
  const whereVals = [];
  for (const f of body.filters || []) {
    where.push(`${ident(f.col)} = ?`);
    whereVals.push(f.val);
  }
  const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';

  const sql = `UPDATE ${ident(table)} SET ${sets}${whereSql}`;
  await env.DB.prepare(sql).bind(...setVals, ...whereVals).run();

  // Return the rows matching the filter (post-update)
  const selSql = `SELECT * FROM ${ident(table)}${whereSql}`;
  const res = await env.DB.prepare(selSql).bind(...whereVals).all();
  const rows = (res.results || []).map((r) => normalizeRow(table, r));

  return json({ data: rows, error: null });
}

async function handleDelete(env, table, body) {
  const where = [];
  const whereVals = [];
  for (const f of body.filters || []) {
    where.push(`${ident(f.col)} = ?`);
    whereVals.push(f.val);
  }
  if (!where.length) return err('Refusing to delete without a filter', 400);

  const sql = `DELETE FROM ${ident(table)} WHERE ${where.join(' AND ')}`;
  const res = await env.DB.prepare(sql).bind(...whereVals).run();

  return json({
    data: [],
    rowsAffected: res.meta ? res.meta.changes : 0,
    error: null,
  });
}

function normalizeValue(v) {
  if (v === true) return 1;
  if (v === false) return 0;
  if (v === null || v === undefined) return null;
  return v;
}

function normalizeRow(table, row) {
  if (table === 'tasks' && row.is_complete !== undefined) {
    return { ...row, is_complete: Boolean(row.is_complete) };
  }
  return row;
}

async function handleStorageUpload(env, bucket, request) {
  if (bucket !== 'flexpack-photos') return err(`Unknown bucket: ${bucket}`, 404);

  const fileName = request.headers.get('x-file-name');
  if (!fileName) return err('Missing x-file-name header', 400);

  const contentType = request.headers.get('x-content-type') || 'application/octet-stream';
  const buf = await request.arrayBuffer();

  await env.PHOTOS.put(fileName, buf, {
    httpMetadata: { contentType },
  });

  const url = `/api/storage/${bucket}/${encodeURIComponent(fileName)}`;
  return json({ data: { path: fileName, publicUrl: url }, error: null });
}

async function handleStorageGet(env, bucket, key) {
  if (bucket !== 'flexpack-photos') return err(`Unknown bucket: ${bucket}`, 404);

  const obj = await env.PHOTOS.get(key);
  if (!obj) return err('Not found', 404);

  const headers = new Headers(CORS);
  headers.set(
    'Content-Type',
    (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream'
  );
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  return new Response(obj.body, { status: 200, headers });
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (path === '/api/health') {
    const row = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM users').first();
    return json({ ok: true, users: row ? row.cnt : 0 });
  }

  // ---- data routes ----
  const dataMatch = path.match(/^\/api\/data\/([A-Za-z_][A-Za-z0-9_]*)\/(select|insert|update|delete)$/);
  if (dataMatch) {
    const table = dataMatch[1];
    const action = dataMatch[2];
    if (!TABLES.has(table)) return err(`Unknown table: ${table}`, 404);

    let body = {};
    if (request.method !== 'GET') {
      try {
        body = await request.json();
      } catch {
        return err('Invalid JSON body', 400);
      }
    }

    try {
      if (action === 'select') return await handleSelect(env, table, body);
      if (action === 'insert') return await handleInsert(env, table, body);
      if (action === 'update') return await handleUpdate(env, table, body);
      if (action === 'delete') return await handleDelete(env, table, body);
    } catch (e) {
      return err(e.message || String(e), 500);
    }
  }

  // ---- storage: upload ----
  const storagePost = path.match(/^\/api\/storage\/([A-Za-z0-9_-]+)$/);
  if (storagePost && request.method === 'POST') {
    try {
      return await handleStorageUpload(env, storagePost[1], request);
    } catch (e) {
      return err(e.message || String(e), 500);
    }
  }

  // ---- storage: get ----
  const storageGet = path.match(/^\/api\/storage\/([A-Za-z0-9_-]+)\/(.+)$/);
  if (storageGet && request.method === 'GET') {
    const key = decodeURIComponent(storageGet[2]);
    return handleStorageGet(env, storageGet[1], key);
  }

  return err('Not found', 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (e) {
      return err(e.message || String(e), 500);
    }
  },
};
