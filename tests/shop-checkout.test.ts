import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const workDir = mkdtempSync(join(tmpdir(), 'shop-checkout-test-'));
const userId = '00000000-0000-4000-8000-000000002101';
let db: typeof import('../src/db/client.js');
let app: ReturnType<typeof import('../src/app.js').createApp>;
let token: string;
let adminToken: string;

const address = {
  receiverName: '小眠',
  phone: '13800138000',
  region: '上海市 浦东新区',
  detail: '世纪大道 1 号',
};

before(async () => {
  process.env.USE_PGLITE = '1';
  process.env.PGLITE_DATA_DIR = join(workDir, 'db');
  process.env.JWT_SECRET = 'local-shop-checkout-test-secret-32';
  process.env.ALIPAY_APP_ID = '';
  db = await import('../src/db/client.js');
  await (await import('../src/db/migrate.js')).runMigrations();
  app = (await import('../src/app.js')).createApp();
  token = await (await import('../src/lib/jwt.js')).signToken({ sub: userId, type: 'user' });
  await db.query(
    `INSERT INTO users (id, username, password_hash) VALUES ($1, 'shop-buyer', 'unused')`,
    [userId],
  );
  await db.query(
    `INSERT INTO energy_accounts (user_id, balance, total_earned, daily_earned, daily_cap)
     VALUES ($1, 100, 100, 200, 200)`,
    [userId],
  );
  await db.query(
    `INSERT INTO shop_products (id, name, category, energy_price, rmb_price, stock, status)
     VALUES
       ('ring', '戒指', 'recommend', 30, 22, 2, 'published'),
       ('pillow', '枕头', 'sleep', 40, 1, 1, 'published'),
       ('freebie', '免费样', 'sleep', 0, 0, 5, 'published'),
       ('open', '不限库存', 'energy', 10, 8, NULL, 'published')`,
  );
  const { signAdminToken } = await import('../src/lib/adminJwt.js');
  const { rows: [role] } = await db.query<{ id: string }>(
    `INSERT INTO admin_roles (name, permissions_json) VALUES ('shop-admin', $1::jsonb) RETURNING id`,
    [JSON.stringify(['*'])],
  );
  const { rows: [admin] } = await db.query<{ id: string }>(
    `INSERT INTO admin_users (username, password_hash, role_id) VALUES ('shop-admin', 'unused', $1) RETURNING id`,
    [role!.id],
  );
  adminToken = await signAdminToken({ sub: admin!.id, role: 'shop-admin', permissions: ['*'] });
});

after(async () => {
  await db?.closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

function authed(path: string, init: RequestInit = {}, bearer = token) {
  return app.request(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

async function balance() {
  const row = await db.query<{ balance: number; daily_earned: number }>(
    `SELECT balance, daily_earned FROM energy_accounts WHERE user_id = $1`,
    [userId],
  );
  return row.rows[0]!;
}

async function stock(id: string) {
  const row = await db.query<{ stock: number | null }>(
    `SELECT stock FROM shop_products WHERE id = $1`,
    [id],
  );
  return row.rows[0]!.stock;
}

test('energy checkout charges once, decrements stock, and rolls back together', async () => {
  const denied = await authed('/shop/purchase', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ productId: 'pillow', quantity: 2 }],
      paymentMethod: 'energy',
      address,
    }),
  });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, 'insufficient_stock');
  assert.equal((await balance()).balance, 100);
  assert.equal(await stock('pillow'), 1);

  const paid = await authed('/shop/purchase', {
    method: 'POST',
    body: JSON.stringify({
      items: [
        { productId: 'pillow', quantity: 1 },
        { productId: 'ring', quantity: 1 },
      ],
      paymentMethod: 'energy',
      address,
    }),
  });
  assert.equal(paid.status, 200);
  const paidBody = await paid.json();
  assert.equal(paidBody.success, true);
  assert.equal(paidBody.orderIds.length, 2);
  assert.equal((await balance()).balance, 30);
  assert.equal(await stock('ring'), 1);
  assert.equal(await stock('pillow'), 0);
  const ledger = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM energy_transactions WHERE user_id = $1 AND type = 'spend'`,
    [userId],
  );
  assert.equal(ledger.rows[0]!.count, '1');

  const orders = await authed('/shop/orders');
  const listed = await orders.json();
  const names = listed.orders.map((order: { productName: string; quantity: number; addressText: string }) => ({
    productName: order.productName,
    quantity: order.quantity,
    addressText: order.addressText,
  }));
  assert.deepEqual(names.map((order: { productName: string }) => order.productName).sort(), ['戒指', '枕头']);
  assert.ok(names.every((order: { quantity: number; addressText: string }) => order.quantity === 1 && order.addressText.includes('13800138000')));
});

test('sandbox payment and an invalid phone never create an order', async () => {
  const sandbox = await authed('/shop/purchase', {
    method: 'POST',
    body: JSON.stringify({ productId: 'ring', paymentMethod: 'sandbox_wechat', address }),
  });
  assert.equal(sandbox.status, 400);
  assert.equal((await sandbox.json()).error, 'payment_unavailable');

  const phone = await authed('/shop/purchase', {
    method: 'POST',
    body: JSON.stringify({
      productId: 'ring',
      paymentMethod: 'energy',
      address: { ...address, phone: '1' },
    }),
  });
  assert.equal(phone.status, 400);
  const methods = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM shop_orders WHERE payment_method = 'sandbox_wechat'`,
  );
  assert.equal(methods.rows[0]!.count, '0');
});

test('free and unlimited products follow the stock and amount rules', async () => {
  const free = await authed('/shop/purchase', {
    method: 'POST',
    body: JSON.stringify({ productId: 'freebie', paymentMethod: 'energy', address }),
  });
  assert.equal(free.status, 400);
  assert.equal((await free.json()).error, 'invalid_amount');

  const open = await authed('/shop/purchase', {
    method: 'POST',
    body: JSON.stringify({ productId: 'open', quantity: 2, paymentMethod: 'energy', address }),
  });
  assert.equal(open.status, 200);
  assert.equal(await stock('open'), null);
  assert.equal((await balance()).balance, 10);
  const snap = await db.query<{ product_snapshot_json: { stockReserved?: boolean } }>(
    `SELECT product_snapshot_json FROM shop_orders WHERE product_id = 'open'`,
  );
  assert.equal(snap.rows[0]!.product_snapshot_json.stockReserved, false);
});

test('admin refund returns energy without the daily cap and restores stock once', async () => {
  const order = await db.query<{ id: string }>(
    `SELECT id FROM shop_orders WHERE product_id = 'ring' AND status = 'completed'`,
  );
  const orderId = order.rows[0]!.id;
  const before = await balance();
  const refunded = await authed(`/admin/orders/${orderId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status: 'refunded', note: '测试退款' }),
  }, adminToken);
  assert.equal(refunded.status, 200);
  const after = await balance();
  assert.equal(after.balance, before.balance + 30);
  assert.equal(after.daily_earned, before.daily_earned);
  assert.equal(await stock('ring'), 2);

  const again = await authed(`/admin/orders/${orderId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status: 'refunded' }),
  }, adminToken);
  assert.equal(again.status, 200);
  assert.equal((await balance()).balance, after.balance);
  assert.equal(await stock('ring'), 2);
});

test('alipay refund is refused when unpaid money cannot be returned', async () => {
  await db.query(
    `INSERT INTO shop_orders
      (user_id, product_id, payment_method, quantity, rmb_amount, status, out_trade_no, product_snapshot_json)
     VALUES ($1, 'ring', 'alipay', 1, 22, 'completed', 'xm-paid-trade', '{"stockReserved":true}')`,
    [userId],
  );
  const row = await db.query<{ id: string }>(
    `SELECT id FROM shop_orders WHERE out_trade_no = 'xm-paid-trade'`,
  );
  const result = await authed(`/admin/orders/${row.rows[0]!.id}/status`, {
    method: 'POST',
    body: JSON.stringify({ status: 'refunded' }),
  }, adminToken);
  assert.equal(result.status, 400);
  const current = await db.query<{ status: string }>(
    `SELECT status FROM shop_orders WHERE id = $1`,
    [row.rows[0]!.id],
  );
  assert.equal(current.rows[0]!.status, 'completed');
});

test('cancelling a pending alipay order releases the reserved stock', async () => {
  await db.query(`UPDATE shop_products SET stock = 1 WHERE id = 'pillow'`);
  await db.query(
    `INSERT INTO shop_orders
      (user_id, product_id, payment_method, quantity, rmb_amount, status, out_trade_no, product_snapshot_json)
     VALUES ($1, 'pillow', 'alipay', 1, 1, 'pending', 'xm-pending-01', '{"name":"枕头","stockReserved":true}')`,
    [userId],
  );
  await db.query(`UPDATE shop_products SET stock = stock - 1 WHERE id = 'pillow'`);
  const cancelled = await authed('/shop/alipay/cancel', {
    method: 'POST',
    body: JSON.stringify({ outTradeNo: 'xm-pending-01' }),
  });
  assert.equal(cancelled.status, 200);
  assert.equal(await stock('pillow'), 1);
  const status = await db.query<{ status: string }>(
    `SELECT status FROM shop_orders WHERE out_trade_no = 'xm-pending-01'`,
  );
  assert.equal(status.rows[0]!.status, 'cancelled');
});
