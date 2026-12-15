// Runs against a real Postgres with pgvector. Skipped unless TEST_DB_HOST is set:
//   TEST_DB_HOST=/tmp TEST_DB_PORT=5433 node --test db.integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const enabled = Boolean(process.env.TEST_DB_HOST);
if (enabled) {
  process.env.DB_HOST = process.env.TEST_DB_HOST;
  process.env.DB_PORT = process.env.TEST_DB_PORT || '5432';
  process.env.DB_APP_PASSWORD = process.env.DB_APP_PASSWORD || 'TestAppPassword1234';
}

test('database: schema, row security and the data API', { skip: !enabled }, async t => {
  const { migrate, withUser, ensureUser, pool } = await import('./db.mjs');
  const { createDbRouter } = await import('./dbApi.mjs');
  await migrate();
  await migrate(); // safe to run twice

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const uid = req.get('x-test-uid');
    req.user = { uid, email: `${uid}@example.com`, name: uid, emailVerified: true };
    next();
  });
  app.use('/api/db', createDbRouter({ withUser, ensureUser }));
  const server = app.listen(0);
  t.after(async () => {
    server.close();
    await pool().end();
  });
  const base = `http://127.0.0.1:${server.address().port}/api/db`;
  const call = async (uid, body, path = '/query') => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-uid': uid },
      body: JSON.stringify(body),
    });
    return { status: r.status, ...(await r.json()) };
  };
  const a = `alice-${Date.now()}`;
  const b = `bob-${Date.now()}`;

  // Profile row is created on first call and readable by its owner only.
  let r = await call(a, { table: 'users', op: 'select', filters: [{ column: 'id', op: 'eq', value: a }], single: 'single' });
  assert.equal(r.status, 200);
  assert.equal(r.data.email, `${a}@example.com`);
  assert.equal(r.data.subscription_tier, 'founder');
  r = await call(b, { table: 'users', op: 'select', filters: [{ column: 'id', op: 'eq', value: a }], single: 'maybe' });
  assert.equal(r.data, null, 'bob cannot read alice');

  // Users can change their name but not their plan.
  r = await call(a, { table: 'users', op: 'update', values: { full_name: 'Alice A' }, filters: [{ column: 'id', op: 'eq', value: a }], returning: true, single: 'single' });
  assert.equal(r.status, 200);
  assert.equal(r.data.full_name, 'Alice A');
  r = await call(a, { table: 'users', op: 'update', values: { subscription_tier: 'enterprise' }, filters: [{ column: 'id', op: 'eq', value: a }] });
  assert.equal(r.status, 400);

  // Conversations: insert with JSON, read back, isolated between users.
  const convId = `conv-${Date.now()}`;
  r = await call(a, {
    table: 'conversations', op: 'upsert', onConflict: 'id', returning: true,
    values: { id: convId, user_id: a, advisor_id: 'mark-cuban', advisor_type: 'celebrity', mode: 'quick_consultation', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r));
  r = await call(a, { table: 'conversations', op: 'select', filters: [{ column: 'user_id', op: 'eq', value: a }], order: [{ column: 'updated_at', ascending: false }] });
  assert.equal(r.data.length, 1);
  assert.deepEqual(r.data[0].messages, [{ role: 'user', content: 'hi' }]);
  r = await call(b, { table: 'conversations', op: 'select' });
  assert.equal(r.data.length, 0, 'bob sees none of alice conversations');
  r = await call(b, { table: 'conversations', op: 'insert', values: { id: `x-${Date.now()}`, user_id: a, advisor_id: 'x', advisor_type: 'celebrity', mode: 'quick_consultation' } });
  assert.equal(r.status, 403, 'bob cannot write as alice');
  r = await call(b, { table: 'conversations', op: 'delete', filters: [{ column: 'id', op: 'eq', value: convId }] });
  assert.equal(r.count, 0, 'bob cannot delete alice conversation');

  // Custom advisors and the "or" filter shape.
  r = await call(a, { table: 'custom_advisors', op: 'insert', returning: true, single: 'single', values: { user_id: a, name: 'Coach', title: 'Mentor', personality_description: 'kind', communication_style: 'direct', background_context: 'ops', expertise: ['sales'] } });
  assert.equal(r.status, 200, JSON.stringify(r));
  r = await call(a, { table: 'custom_advisors', op: 'select', columns: 'id,name', or: [[{ column: 'name', op: 'eq', value: 'Coach' }, { column: 'name', op: 'eq', value: 'none' }]] });
  assert.equal(r.data.length, 1);
  assert.deepEqual(Object.keys(r.data[0]).sort(), ['id', 'name']);

  // Advisors catalog is readable and not writable.
  r = await call(a, { table: 'celebrity_advisors', op: 'select' });
  assert.equal(r.status, 200);
  r = await call(a, { table: 'celebrity_advisors', op: 'insert', values: { id: 'x', name: 'x' } });
  assert.ok(r.status >= 400);

  // Unknown tables and columns are refused before reaching SQL.
  r = await call(a, { table: 'pg_authid', op: 'select' });
  assert.equal(r.status, 400);
  r = await call(a, { table: 'users', op: 'select', columns: 'id; drop table users' });
  assert.equal(r.status, 400);

  // Events are insert-only for the owner.
  r = await call(a, { table: 'user_events', op: 'insert', values: { user_id: a, session_id: 's1', event_type: 'page_view', event_category: 'nav', event_name: 'home', event_data: { page: '/' } } });
  assert.equal(r.status, 200, JSON.stringify(r));

  // RPC runs as the user.
  r = await call(a, { document_ids_array: ['00000000-0000-0000-0000-000000000000'], metric_types_filter: null }, '/rpc/compare_financial_metrics');
  assert.ok(r.status === 200 || r.status === 400, JSON.stringify(r));
});
