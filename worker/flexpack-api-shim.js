/* ============================================================
 * FlexPack API shim
 * ------------------------------------------------------------
 * Drop-in replacement for the supabase-js query builder that
 * the app originally used. Every `sb.from(...).select(...)`
 * call site in index.html stays untouched — this shim just
 * translates the builder calls into HTTP requests against the
 * Cloudflare Worker (D1 + R2 backend).
 * ============================================================ */
(function () {
  const API_BASE = (window.FLEXPACK_API_BASE || '').replace(/\/$/, '');

  async function post(path, body) {
    const res = await fetch(API_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let payload;
    try {
      payload = await res.json();
    } catch (e) {
      throw new Error(`API ${res.status}: invalid JSON response`);
    }
    if (!res.ok) {
      const msg = (payload && payload.error && payload.error.message) || `API ${res.status}`;
      throw new Error(msg);
    }
    return payload;
  }

  /* ---------- query builder ---------- */
  class QueryBuilder {
    constructor(table) {
      this.table = table;
      this._filters = [];
      this._order = null;
      this._limit = null;
      this._select = '*';
      this._count = null;
      this._head = false;
      this._single = false;
      this._mode = 'select'; // select | insert | update | delete
      this._payload = null;
    }

    select(cols, opts) {
      this._select = cols || '*';
      if (opts && opts.count) this._count = opts.count;
      if (opts && opts.head) this._head = true;
      return this;
    }

    insert(records) {
      this._mode = 'insert';
      this._payload = Array.isArray(records) ? records : [records];
      return this;
    }

    update(updates) {
      this._mode = 'update';
      this._payload = updates;
      return this;
    }

    delete() {
      this._mode = 'delete';
      return this;
    }

    eq(col, val) {
      this._filters.push({ col, val });
      return this;
    }

    order(by, opts) {
      // supabase-js uses { ascending: false }. Accept both spellings.
      const asc = opts && opts.ascending === false ? false : !(opts && opts.asc === false);
      this._order = { by, asc };
      return this;
    }

    limit(n) {
      this._limit = n;
      return this;
    }

    single() {
      this._single = true;
      return this;
    }

    /* Thenable — `await query` runs the request */
    then(resolve, reject) {
      return this._execute().then(resolve, reject);
    }

    async _execute() {
      try {
        const base = `/api/data/${this.table}`;

        if (this._mode === 'insert') {
          const r = await post(`${base}/insert`, { records: this._payload });
          return { data: r.data, error: null, count: null };
        }

        if (this._mode === 'update') {
          const r = await post(`${base}/update`, {
            filters: this._filters,
            updates: this._payload,
          });
          return { data: r.data, error: null, count: null };
        }

        if (this._mode === 'delete') {
          const r = await post(`${base}/delete`, { filters: this._filters });
          return { data: r.data, error: null, count: null };
        }

        // select
        const body = {
          cols: this._select,
          filters: this._filters,
          order: this._order,
          limit: this._limit,
          head: this._head,
          count: this._count,
          single: this._single,
        };
        const r = await post(`${base}/select`, body);
        return { data: r.data, error: r.error || null, count: r.count };
      } catch (e) {
        // Mirror supabase-js: it never throws on query failure, it returns {error}
        return { data: null, error: { message: e.message || String(e) }, count: null };
      }
    }
  }

  /* ---------- storage ---------- */
  function makeStorage() {
    return {
      from(bucket) {
        return {
          async upload(fileName, file, _opts) {
            try {
              const res = await fetch(
                `${API_BASE}/api/storage/${bucket}`,
                {
                  method: 'POST',
                  headers: {
                    'x-file-name': fileName,
                    'x-content-type': file.type || 'application/octet-stream',
                  },
                  body: file,
                }
              );
              let payload;
              try {
                payload = await res.json();
              } catch (e) {
                payload = null;
              }
              if (!res.ok) {
                return {
                  data: null,
                  error: { message: (payload && payload.error && payload.error.message) || `Upload failed (${res.status})` },
                };
              }
              return { data: payload.data, error: null };
            } catch (e) {
              return { data: null, error: { message: e.message || String(e) } };
            }
          },
          getPublicUrl(fileName) {
            return {
              data: {
                publicUrl: `${API_BASE}/api/storage/${bucket}/${encodeURIComponent(fileName)}`,
              },
            };
          },
        };
      },
    };
  }

  /* ---------- public client ---------- */
  window.CreateFlexpackClient = function () {
    return {
      from(table) {
        return new QueryBuilder(table);
      },
      storage: makeStorage(),
    };
  };
})();
