import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('admin catalog serves the loaded definition and checks current role permissions', async () => {
  const dbDir = await mkdtemp(join(tmpdir(), 'xiaomian-ontology-'));
  process.env.USE_PGLITE = '1';
  process.env.PGLITE_DATA_DIR = dbDir;
  process.env.JWT_SECRET = 'ontology-test-secret-used-only-locally';
  const { query, closeDb } = await import('../src/db/client.js');
  try {
    const { signAdminToken } = await import('../src/lib/adminJwt.js');
    const { createApp } = await import('../src/app.js');
    await query('CREATE TABLE admin_roles (id TEXT PRIMARY KEY, name TEXT, permissions_json JSONB)');
    await query('CREATE TABLE admin_users (id TEXT PRIMARY KEY, username TEXT, password_hash TEXT, display_name TEXT, status TEXT, role_id TEXT)');
    await query("INSERT INTO admin_roles VALUES ('reader', 'reader', '[\"ontology:read\"]')");
    await query("INSERT INTO admin_users VALUES ('admin', 'reader', 'unused', '', 'active', 'reader')");
    const token = await signAdminToken({ sub: 'admin', role: 'reader', permissions: ['ontology:read'] });
    const app = createApp();
    const url = '/admin/ontology/catalog';
    const headers = { Authorization: 'Bearer ' + token };
    assert.equal((await app.request(url)).status, 401);
    const response = await app.request(url, { headers });
    assert.equal(response.status, 200);
    const { checksum, ...definition } = await response.json();
    assert.match(definition.ontologyVersion, /^\d+\.\d+\.\d+$/);
    const ids = definition.entries.map((entry: { id: string }) => entry.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes('sleep.summary'));
    assert.equal(checksum, createHash('sha256').update(JSON.stringify(definition)).digest('hex'));
    await query("UPDATE admin_roles SET permissions_json = '[]'");
    assert.equal((await app.request(url, { headers })).status, 403);
  } finally {
    await closeDb();
    await rm(dbDir, { recursive: true, force: true });
  }
});
