import { randomBytes } from 'node:crypto';
import { query, withTransaction, type SqlQuery } from '../db/client.js';
import { config } from '../config.js';
import type { ShopProduct } from '../config/shopProducts.js';
import {
  buildAppPayParams,
  closeAlipayTrade,
  isAlipayConfigured,
  isPaidTradeStatus,
  queryAlipayTrade,
  refundAlipayTrade,
  toOrderString,
  verifyAlipayNotify,
} from '../lib/alipay.js';
import { changeEnergyBalance } from './energyLedger.js';
import { ensureEnergyAccount, getEnergyAccount } from './energy.js';

interface ShopProductRow {
  id: string;
  category: ShopProductCategory;
  icon: string;
  name: string;
  summary: string;
  description: string;
  ai_reason: string;
  shop_name: string;
  image_slides: unknown;
  details: unknown;
  energy_price: number;
  original_energy_price: number;
  rmb_price: string;
  original_rmb_price: string;
  stock: number | null;
  status: 'draft' | 'published' | 'archived';
  sort_order: number;
}

export interface ShopProductInput {
  id?: string;
  category: ShopProductCategory;
  icon: string;
  name: string;
  summary: string;
  description: string;
  aiReason: string;
  shopName: string;
  imageSlides: string[];
  details: string[];
  energyPrice: number;
  originalEnergyPrice: number;
  rmbPrice: number;
  originalRmbPrice: number;
  stock?: number | null;
  status: 'draft' | 'published' | 'archived';
  sortOrder: number;
}

type OrderStatus = 'pending' | 'completed' | 'cancelled' | 'refunded';
type ShopProductCategory = 'recommend' | 'sleep' | 'wellness' | 'beauty' | 'energy';

export interface ShippingAddressSnapshot {
  receiverName: string;
  phone: string;
  region: string;
  detail: string;
}

interface AdminOrderRow {
  id: string;
  user_id: string;
  username: string | null;
  nickname: string | null;
  phone: string | null;
  product_id: string;
  product_name: string | null;
  payment_method: string;
  quantity: number;
  energy_spent: number | null;
  rmb_amount: string | null;
  status: OrderStatus;
  created_at: Date;
  updated_at: Date;
  address_snapshot_json: unknown;
}

interface OrderEventRow {
  id: string;
  order_id: string;
  event_type: string;
  before_status: string | null;
  after_status: string | null;
  note: string | null;
  actor_type: string;
  actor_id: string | null;
  metadata_json: unknown;
  created_at: Date;
}

function stringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function mapProduct(row: ShopProductRow): ShopProduct {
  return {
    id: row.id,
    category: row.category,
    icon: row.icon,
    name: row.name,
    summary: row.summary,
    description: row.description,
    aiReason: row.ai_reason,
    shopName: row.shop_name,
    imageSlides: stringArray(row.image_slides),
    details: stringArray(row.details),
    energyPrice: row.energy_price,
    originalEnergyPrice: row.original_energy_price,
    rmbPrice: Number(row.rmb_price),
    originalRmbPrice: Number(row.original_rmb_price),
    stock: row.stock,
    status: row.status,
    sortOrder: row.sort_order,
  };
}

function normalizeAddressSnapshot(input?: ShippingAddressSnapshot | null) {
  if (!input) return null;
  return {
    receiverName: input.receiverName?.trim() ?? '',
    phone: input.phone?.trim() ?? '',
    region: input.region?.trim() ?? '',
    detail: input.detail?.trim() ?? '',
  };
}

function productSnapshot(product: ShopProduct, stockReserved = false) {
  return {
    id: product.id,
    category: product.category,
    name: product.name,
    icon: product.icon,
    summary: product.summary,
    energyPrice: product.energyPrice,
    rmbPrice: product.rmbPrice,
    stockReserved,
  };
}

class ShopFlowError extends Error {
  constructor(
    readonly code: 'product_not_found' | 'insufficient_stock' | 'insufficient_balance' | 'invalid_amount' | 'empty_cart' | 'refund_failed',
    readonly messageText = '',
  ) {
    super(messageText || code);
  }
}

const PRODUCT_COLUMNS = `id, category, icon, name, summary, description, ai_reason, shop_name,
            image_slides, details, energy_price, original_energy_price,
            rmb_price, original_rmb_price, stock, status, sort_order`;

function mergePurchaseItems(items: Array<{ productId: string; quantity?: number }>) {
  const merged = new Map<string, number>();
  for (const item of items) {
    const productId = item.productId.trim();
    if (!productId) continue;
    const quantity = Math.max(1, Math.min(item.quantity ?? 1, 99));
    merged.set(productId, Math.min(99, (merged.get(productId) ?? 0) + quantity));
  }
  return [...merged.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([productId, quantity]) => ({ productId, quantity }));
}

function stockWasReserved(snapshot: unknown): boolean {
  return Boolean(
    snapshot
    && typeof snapshot === 'object'
    && (snapshot as { stockReserved?: unknown }).stockReserved === true,
  );
}

async function restoreReservedStock(
  q: SqlQuery,
  row: { product_id: string; quantity: number; product_snapshot_json: unknown },
) {
  if (!stockWasReserved(row.product_snapshot_json)) return;
  await q(
    `UPDATE shop_products
     SET stock = CASE WHEN stock IS NULL THEN NULL ELSE stock + $2 END,
         updated_at = NOW()
     WHERE id = $1`,
    [row.product_id, row.quantity],
  );
}

async function writeOrderEvent(params: {
  orderId: string;
  eventType: string;
  beforeStatus?: string | null;
  afterStatus?: string | null;
  note?: string;
  actorType?: 'system' | 'admin' | 'user';
  actorId?: string;
  metadata?: unknown;
}, q: SqlQuery = query) {
  await q(
    `INSERT INTO shop_order_events
      (order_id, event_type, before_status, after_status, note, actor_type, actor_id, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      params.orderId,
      params.eventType,
      params.beforeStatus ?? null,
      params.afterStatus ?? null,
      params.note ?? null,
      params.actorType ?? 'system',
      params.actorId ?? null,
      JSON.stringify(params.metadata ?? {}),
    ],
  );
}

export async function listProducts(options: { includeArchived?: boolean } = {}) {
  const where = options.includeArchived ? '' : `WHERE status = 'published'`;
  const result = await query<ShopProductRow>(
    `SELECT id, category, icon, name, summary, description, ai_reason, shop_name,
            image_slides, details, energy_price, original_energy_price,
            rmb_price, original_rmb_price, stock, status, sort_order
     FROM shop_products
     ${where}
     ORDER BY sort_order ASC, created_at DESC`,
  );
  return result.rows.map(mapProduct);
}

export async function getProduct(productId: string, options: { includeUnpublished?: boolean } = {}) {
  const whereStatus = options.includeUnpublished ? '' : `AND status = 'published'`;
  const result = await query<ShopProductRow>(
    `SELECT id, category, icon, name, summary, description, ai_reason, shop_name,
            image_slides, details, energy_price, original_energy_price,
            rmb_price, original_rmb_price, stock, status, sort_order
     FROM shop_products
     WHERE id = $1 ${whereStatus}
     LIMIT 1`,
    [productId],
  );
  const row = result.rows[0];
  if (row) return mapProduct(row);
  return undefined;
}

export async function createProduct(input: ShopProductInput) {
  const id = input.id?.trim() || `p-${Date.now()}`;
  const result = await query<ShopProductRow>(
    `INSERT INTO shop_products (
      id, category, icon, name, summary, description, ai_reason, shop_name, image_slides,
      details, energy_price, original_energy_price, rmb_price, original_rmb_price,
      stock, status, sort_order, published_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16, $17,
            CASE WHEN $16 = 'published' THEN NOW() ELSE NULL END)
    RETURNING id, category, icon, name, summary, description, ai_reason, shop_name, image_slides,
              details, energy_price, original_energy_price, rmb_price, original_rmb_price,
              stock, status, sort_order`,
    [
      id,
      input.category,
      input.icon,
      input.name,
      input.summary,
      input.description,
      input.aiReason,
      input.shopName,
      JSON.stringify(input.imageSlides),
      JSON.stringify(input.details),
      input.energyPrice,
      input.originalEnergyPrice,
      input.rmbPrice,
      input.originalRmbPrice,
      input.stock ?? null,
      input.status,
      input.sortOrder,
    ],
  );
  return mapProduct(result.rows[0]!);
}

export async function updateProduct(productId: string, input: ShopProductInput) {
  const before = await getProduct(productId, { includeUnpublished: true });
  if (!before) return null;
  const result = await query<ShopProductRow>(
    `UPDATE shop_products SET
      category = $2,
      icon = $3,
      name = $4,
      summary = $5,
      description = $6,
      ai_reason = $7,
      shop_name = $8,
      image_slides = $9::jsonb,
      details = $10::jsonb,
      energy_price = $11,
      original_energy_price = $12,
      rmb_price = $13,
      original_rmb_price = $14,
      stock = $15,
      status = $16,
      sort_order = $17,
      published_at = CASE WHEN $16 = 'published' AND published_at IS NULL THEN NOW() ELSE published_at END,
      updated_at = NOW()
     WHERE id = $1
     RETURNING id, category, icon, name, summary, description, ai_reason, shop_name, image_slides,
               details, energy_price, original_energy_price, rmb_price, original_rmb_price,
               stock, status, sort_order`,
    [
      productId,
      input.category,
      input.icon,
      input.name,
      input.summary,
      input.description,
      input.aiReason,
      input.shopName,
      JSON.stringify(input.imageSlides),
      JSON.stringify(input.details),
      input.energyPrice,
      input.originalEnergyPrice,
      input.rmbPrice,
      input.originalRmbPrice,
      input.stock ?? null,
      input.status,
      input.sortOrder,
    ],
  );
  return { before, after: mapProduct(result.rows[0]!) };
}

export async function setProductStatus(productId: string, status: 'draft' | 'published' | 'archived') {
  const before = await getProduct(productId, { includeUnpublished: true });
  if (!before) return null;
  const result = await query<ShopProductRow>(
    `UPDATE shop_products
     SET status = $2,
         published_at = CASE WHEN $2 = 'published' AND published_at IS NULL THEN NOW() ELSE published_at END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, category, icon, name, summary, description, ai_reason, shop_name, image_slides,
               details, energy_price, original_energy_price, rmb_price, original_rmb_price,
               stock, status, sort_order`,
    [productId, status],
  );
  return { before, after: mapProduct(result.rows[0]!) };
}

export async function purchaseWithEnergy(
  userId: string,
  items: Array<{ productId: string; quantity?: number }>,
  addressSnapshot?: ShippingAddressSnapshot | null,
) {
  const merged = mergePurchaseItems(items);
  if (!merged.length) return { success: false as const, error: 'empty_cart' as const };
  await ensureEnergyAccount(userId);

  try {
    const orderIds = await withTransaction(async (q) => {
      const resolved: Array<{ product: ShopProduct; quantity: number; reserve: boolean }> = [];
      for (const item of merged) {
        const locked = await q<ShopProductRow>(
          `SELECT ${PRODUCT_COLUMNS} FROM shop_products WHERE id = $1 FOR UPDATE`,
          [item.productId],
        );
        const row = locked.rows[0];
        if (!row || row.status !== 'published') throw new ShopFlowError('product_not_found');
        const product = mapProduct(row);
        if (product.stock != null && product.stock < item.quantity) throw new ShopFlowError('insufficient_stock');
        resolved.push({ product, quantity: item.quantity, reserve: product.stock != null });
      }

      const energySpent = resolved.reduce((sum, row) => sum + row.product.energyPrice * row.quantity, 0);
      if (energySpent <= 0) throw new ShopFlowError('invalid_amount');
      const description = resolved.length === 1
        ? `购买商品：${resolved[0]!.product.name}${resolved[0]!.quantity > 1 ? ` x${resolved[0]!.quantity}` : ''}`
        : `购买商品：${resolved.length} 件`;
      const spent = await changeEnergyBalance(q, {
        userId,
        amount: energySpent,
        type: 'spend',
        description,
        sourceId: `shop:energy:${Date.now()}:${randomBytes(4).toString('hex')}`,
      });
      if (!spent.ok || spent.duplicate) throw new ShopFlowError('insufficient_balance');

      const ids: string[] = [];
      const addressJson = JSON.stringify(normalizeAddressSnapshot(addressSnapshot));
      for (const row of resolved) {
        if (row.reserve) {
          const updated = await q(
            `UPDATE shop_products
             SET stock = stock - $2, updated_at = NOW()
             WHERE id = $1 AND stock >= $2`,
            [row.product.id, row.quantity],
          );
          if ((updated.rowCount ?? 0) < 1) throw new ShopFlowError('insufficient_stock');
        }
        const inserted = await q<{ id: string }>(
          `INSERT INTO shop_orders
            (user_id, product_id, payment_method, quantity, energy_spent, status, product_snapshot_json, address_snapshot_json)
           VALUES ($1, $2, 'energy', $3, $4, 'completed', $5::jsonb, $6::jsonb)
           RETURNING id`,
          [
            userId,
            row.product.id,
            row.quantity,
            row.product.energyPrice * row.quantity,
            JSON.stringify(productSnapshot(row.product, row.reserve)),
            addressJson,
          ],
        );
        const orderId = inserted.rows[0]!.id;
        ids.push(orderId);
        await writeOrderEvent({
          orderId,
          eventType: 'created',
          afterStatus: 'completed',
          actorType: 'user',
          actorId: userId,
          metadata: { paymentMethod: 'energy', productId: row.product.id, quantity: row.quantity },
        }, q);
      }
      return ids;
    });

    return {
      success: true as const,
      orderId: orderIds[0]!,
      orderIds,
      account: await getEnergyAccount(userId),
    };
  } catch (err) {
    if (err instanceof ShopFlowError) {
      return {
        success: false as const,
        error: err.code,
        account: err.code === 'insufficient_balance' ? await getEnergyAccount(userId) : undefined,
      };
    }
    throw err;
  }
}

export async function purchaseSandboxRmb() {
  return { success: false as const, error: 'payment_unavailable' as const };
}

function toCents(value: string | number): number {
  return Math.round(Number(value) * 100);
}

function formatRmbAmount(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

function newOutTradeNo(): string {
  return `xm${Date.now()}${randomBytes(4).toString('hex')}`;
}

export async function createAlipayAppPayment(
  userId: string,
  items: Array<{ productId: string; quantity?: number }>,
  addressSnapshot?: ShippingAddressSnapshot | null,
) {
  if (!isAlipayConfigured(config.alipay)) {
    return { success: false as const, error: 'alipay_not_configured' as const };
  }
  const merged = mergePurchaseItems(items);
  if (!merged.length) {
    return { success: false as const, error: 'empty_cart' as const };
  }

  let created: { outTradeNo: string; orderIds: string[]; totalAmount: number; subject: string };
  try {
    created = await withTransaction(async (q) => {
      const resolved: Array<{ product: ShopProduct; quantity: number; reserve: boolean }> = [];
      for (const item of merged) {
        const locked = await q<ShopProductRow>(
          `SELECT ${PRODUCT_COLUMNS} FROM shop_products WHERE id = $1 FOR UPDATE`,
          [item.productId],
        );
        const row = locked.rows[0];
        if (!row || row.status !== 'published') throw new ShopFlowError('product_not_found');
        const product = mapProduct(row);
        if (product.stock != null && product.stock < item.quantity) throw new ShopFlowError('insufficient_stock');
        resolved.push({ product, quantity: item.quantity, reserve: product.stock != null });
      }

      const totalAmount = resolved.reduce((sum, row) => sum + row.product.rmbPrice * row.quantity, 0);
      if (totalAmount <= 0) throw new ShopFlowError('invalid_amount');
      const outTradeNo = newOutTradeNo();
      const subject = resolved.length === 1
        ? `${resolved[0]!.product.name}${resolved[0]!.quantity > 1 ? ` x${resolved[0]!.quantity}` : ''}`
        : `小眠商城 ${resolved.length} 件商品`;
      const orderIds: string[] = [];
      const addressJson = JSON.stringify(normalizeAddressSnapshot(addressSnapshot));

      for (const row of resolved) {
        if (row.reserve) {
          const updated = await q(
            `UPDATE shop_products
             SET stock = stock - $2, updated_at = NOW()
             WHERE id = $1 AND stock >= $2`,
            [row.product.id, row.quantity],
          );
          if ((updated.rowCount ?? 0) < 1) throw new ShopFlowError('insufficient_stock');
        }
        const inserted = await q<{ id: string }>(
          `INSERT INTO shop_orders
            (user_id, product_id, payment_method, quantity, rmb_amount, status,
             product_snapshot_json, address_snapshot_json, out_trade_no)
           VALUES ($1, $2, 'alipay', $3, $4, 'pending', $5::jsonb, $6::jsonb, $7)
           RETURNING id`,
          [
            userId,
            row.product.id,
            row.quantity,
            row.product.rmbPrice * row.quantity,
            JSON.stringify(productSnapshot(row.product, row.reserve)),
            addressJson,
            outTradeNo,
          ],
        );
        const orderId = inserted.rows[0]!.id;
        orderIds.push(orderId);
        await writeOrderEvent({
          orderId,
          eventType: 'created',
          afterStatus: 'pending',
          actorType: 'user',
          actorId: userId,
          metadata: { paymentMethod: 'alipay', productId: row.product.id, quantity: row.quantity, outTradeNo },
        }, q);
      }
      return { outTradeNo, orderIds, totalAmount, subject };
    });
  } catch (err) {
    if (err instanceof ShopFlowError) return { success: false as const, error: err.code };
    throw err;
  }

  try {
    const params = buildAppPayParams(config.alipay, {
      outTradeNo: created.outTradeNo,
      totalAmount: formatRmbAmount(created.totalAmount),
      subject: created.subject.slice(0, 256),
    });
    return {
      success: true as const,
      outTradeNo: created.outTradeNo,
      orderIds: created.orderIds,
      orderString: toOrderString(params),
      totalAmount: formatRmbAmount(created.totalAmount),
      subject: created.subject,
    };
  } catch (err) {
    await cancelPendingAlipayOrders(userId, created.outTradeNo);
    throw err;
  }
}

export async function cancelPendingAlipayOrders(userId: string, outTradeNo: string) {
  const owned = await query<{ id: string; status: string }>(
    `SELECT id, status FROM shop_orders WHERE user_id = $1 AND out_trade_no = $2`,
    [userId, outTradeNo],
  );
  if (!owned.rows.length) return { success: false as const, error: 'not_found' as const };
  if (owned.rows.some((row) => row.status === 'completed')) {
    return { success: false as const, error: 'already_paid' as const };
  }

  if (isAlipayConfigured(config.alipay)) {
    const queried = await queryAlipayTrade(config.alipay, outTradeNo);
    if (queried.code === '10000' && isPaidTradeStatus(queried.tradeStatus)) {
      await markAlipayOrdersPaid(outTradeNo, queried.tradeNo, queried.totalAmount);
      return { success: false as const, error: 'already_paid' as const };
    }
    const unpaid = queried.code === '40004'
      || (queried.code === '10000' && !isPaidTradeStatus(queried.tradeStatus));
    if (!unpaid) return { success: false as const, error: 'cancel_unavailable' as const };
    await closeAlipayTrade(config.alipay, outTradeNo);
  }

  return withTransaction(async (q) => {
    const rows = await q<{
      id: string;
      status: string;
      product_id: string;
      quantity: number;
      product_snapshot_json: unknown;
    }>(
      `SELECT id, status, product_id, quantity, product_snapshot_json
       FROM shop_orders
       WHERE user_id = $1 AND out_trade_no = $2
       FOR UPDATE`,
      [userId, outTradeNo],
    );
    if (rows.rows.some((row) => row.status === 'completed')) {
      return { success: false as const, error: 'already_paid' as const };
    }
    let cancelled = 0;
    for (const row of rows.rows) {
      if (row.status !== 'pending') continue;
      await q(
        `UPDATE shop_orders SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
        [row.id],
      );
      await restoreReservedStock(q, row);
      await writeOrderEvent({
        orderId: row.id,
        eventType: 'cancelled',
        beforeStatus: 'pending',
        afterStatus: 'cancelled',
        actorType: 'user',
        actorId: userId,
        metadata: { outTradeNo },
      }, q);
      cancelled += 1;
    }
    return { success: true as const, cancelled };
  });
}

async function markAlipayOrdersPaid(outTradeNo: string, alipayTradeNo: string | undefined, totalAmount: string | undefined) {
  return withTransaction(async (q) => {
    const pending = await q<{
      id: string;
      status: string;
      rmb_amount: string;
      quantity: number;
      product_id: string;
      product_snapshot_json: unknown;
    }>(
      `SELECT id, status, rmb_amount::text AS rmb_amount, quantity, product_id, product_snapshot_json
       FROM shop_orders
       WHERE out_trade_no = $1
       FOR UPDATE`,
      [outTradeNo],
    );
    if (!pending.rows.length) {
      return { ok: false as const, error: 'order_not_found' as const };
    }

    const expectedCents = pending.rows.reduce((sum, row) => sum + toCents(row.rmb_amount), 0);
    if (totalAmount != null && toCents(totalAmount) !== expectedCents) {
      return { ok: false as const, error: 'amount_mismatch' as const };
    }

    const actionable = pending.rows.filter((row) => row.status === 'pending' || row.status === 'cancelled');
    if (!actionable.length) {
      if (pending.rows.every((row) => row.status === 'completed')) {
        return { ok: true as const, alreadyPaid: true, orderIds: pending.rows.map((row) => row.id) };
      }
      return { ok: false as const, error: 'order_not_found' as const };
    }

    for (const row of actionable) {
      if (row.status === 'cancelled' && stockWasReserved(row.product_snapshot_json)) {
        await q(
          `UPDATE shop_products
           SET stock = CASE WHEN stock IS NULL THEN NULL ELSE stock - $2 END,
               updated_at = NOW()
           WHERE id = $1`,
          [row.product_id, row.quantity],
        );
      }
      await q(
        `UPDATE shop_orders
         SET status = 'completed',
             alipay_trade_no = COALESCE($2, alipay_trade_no),
             updated_at = NOW()
         WHERE id = $1`,
        [row.id, alipayTradeNo ?? null],
      );
      await writeOrderEvent({
        orderId: row.id,
        eventType: 'paid',
        beforeStatus: row.status,
        afterStatus: 'completed',
        metadata: { outTradeNo, alipayTradeNo },
      }, q);
    }

    return { ok: true as const, alreadyPaid: false, orderIds: pending.rows.map((row) => row.id) };
  });
}

export async function handleAlipayNotify(payload: Record<string, string>) {
  if (!isAlipayConfigured(config.alipay)) {
    return { ok: false as const, error: 'alipay_not_configured' as const };
  }
  if (!verifyAlipayNotify(payload, config.alipay.alipayPublicKey, config.alipay.appId)) {
    return { ok: false as const, error: 'bad_sign' as const };
  }
  if (!isPaidTradeStatus(payload.trade_status)) {
    return { ok: true as const, ignored: true };
  }
  return markAlipayOrdersPaid(payload.out_trade_no, payload.trade_no, payload.total_amount);
}

export async function confirmAlipayPayment(userId: string, outTradeNo: string) {
  if (!isAlipayConfigured(config.alipay)) {
    return { success: false as const, error: 'alipay_not_configured' as const };
  }
  const owned = await query<{ id: string; status: string }>(
    `SELECT id, status FROM shop_orders WHERE out_trade_no = $1 AND user_id = $2`,
    [outTradeNo, userId],
  );
  if (!owned.rows.length) {
    return { success: false as const, error: 'order_not_found' as const };
  }
  if (owned.rows.every((row) => row.status === 'completed')) {
    return { success: true as const, status: 'completed' as const, outTradeNo };
  }

  const queried = await queryAlipayTrade(config.alipay, outTradeNo);
  if (queried.code === '10000' && isPaidTradeStatus(queried.tradeStatus)) {
    const paid = await markAlipayOrdersPaid(outTradeNo, queried.tradeNo, queried.totalAmount);
    if (!paid.ok) return { success: false as const, error: paid.error };
    return { success: true as const, status: 'completed' as const, outTradeNo };
  }

  return {
    success: true as const,
    status: 'pending' as const,
    outTradeNo,
    alipayStatus: queried.tradeStatus ?? queried.msg,
  };
}

export async function getAlipayPayment(userId: string, outTradeNo: string) {
  const rows = await query<{ id: string; status: string; rmb_amount: string }>(
    `SELECT id, status, rmb_amount::text AS rmb_amount
     FROM shop_orders
     WHERE out_trade_no = $1 AND user_id = $2`,
    [outTradeNo, userId],
  );
  if (!rows.rows.length) return null;
  const completed = rows.rows.every((row) => row.status === 'completed');
  const closed = rows.rows.every((row) => row.status === 'cancelled' || row.status === 'refunded');
  return {
    outTradeNo,
    status: completed ? 'completed' : closed ? 'cancelled' : 'pending',
    orderIds: rows.rows.map((row) => row.id),
    totalAmount: formatRmbAmount(rows.rows.reduce((sum, row) => sum + Number(row.rmb_amount), 0)),
  };
}

function snapshotName(raw: unknown, fallback: string): string {
  if (!raw || typeof raw !== 'object') return fallback;
  const name = (raw as { name?: unknown }).name;
  return typeof name === 'string' && name.trim() ? name.trim() : fallback;
}

function formatAddressText(snapshot: ShippingAddressSnapshot | null): string {
  if (!snapshot) return '';
  return [snapshot.receiverName, snapshot.phone, snapshot.region, snapshot.detail].filter(Boolean).join(' ');
}

function isoTime(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function listUserOrders(userId: string, limit = 50) {
  const row = await query<{
    id: string;
    product_id: string;
    payment_method: string;
    quantity: number;
    energy_spent: number | null;
    rmb_amount: string | null;
    status: string;
    created_at: Date | string;
    product_snapshot_json: unknown;
    address_snapshot_json: unknown;
    out_trade_no: string | null;
  }>(
    `SELECT id, product_id, payment_method, quantity, energy_spent, rmb_amount::text AS rmb_amount,
            status, created_at, product_snapshot_json, address_snapshot_json, out_trade_no
     FROM shop_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
  return row.rows.map((r) => ({
    id: r.id,
    productId: r.product_id,
    productName: snapshotName(r.product_snapshot_json, r.product_id),
    quantity: r.quantity ?? 1,
    paymentMethod: r.payment_method,
    energySpent: r.energy_spent,
    rmbAmount: r.rmb_amount != null ? Number(r.rmb_amount) : null,
    status: r.status,
    addressText: formatAddressText(parseAddressSnapshot(r.address_snapshot_json)),
    outTradeNo: r.out_trade_no,
    createdAt: isoTime(r.created_at),
  }));
}

function maskPhoneForAdmin(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return phone;
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

function parseAddressSnapshot(raw: unknown): ShippingAddressSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const receiverName = typeof o.receiverName === 'string' ? o.receiverName.trim() : '';
  const phone = typeof o.phone === 'string' ? o.phone.trim() : '';
  const region = typeof o.region === 'string' ? o.region.trim() : '';
  const detail = typeof o.detail === 'string' ? o.detail.trim() : '';
  if (!receiverName && !phone && !region && !detail) return null;
  return { receiverName, phone, region, detail };
}

function mapAdminOrder(row: AdminOrderRow) {
  return {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    nickname: row.nickname,
    phoneMasked: maskPhoneForAdmin(row.phone),
    productId: row.product_id,
    productName: row.product_name ?? row.product_id,
    paymentMethod: row.payment_method,
    quantity: row.quantity,
    energySpent: row.energy_spent,
    rmbAmount: row.rmb_amount != null ? Number(row.rmb_amount) : null,
    status: row.status,
    address: parseAddressSnapshot(row.address_snapshot_json),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapOrderEvent(row: OrderEventRow) {
  return {
    id: row.id,
    orderId: row.order_id,
    eventType: row.event_type,
    beforeStatus: row.before_status,
    afterStatus: row.after_status,
    note: row.note,
    actorType: row.actor_type,
    actorId: row.actor_id,
    metadata: row.metadata_json,
    createdAt: row.created_at.toISOString(),
  };
}

export async function listOrdersForAdmin(params: {
  q?: string;
  status?: OrderStatus;
  paymentMethod?: string;
  page: number;
  pageSize: number;
}) {
  const page = Math.max(1, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const where: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (params.status) {
    where.push(`o.status = $${idx++}`);
    values.push(params.status);
  }
  if (params.paymentMethod) {
    where.push(`o.payment_method = $${idx++}`);
    values.push(params.paymentMethod);
  }
  if (params.q?.trim()) {
    const q = `%${params.q.trim()}%`;
    where.push(`(o.id::text ILIKE $${idx} OR o.product_id ILIKE $${idx} OR u.username ILIKE $${idx} OR u.phone ILIKE $${idx} OR p.nickname ILIKE $${idx})`);
    values.push(q);
    idx += 1;
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const count = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM shop_orders o
     JOIN users u ON u.id = o.user_id
     LEFT JOIN user_profiles p ON p.user_id = u.id
     ${whereSql}`,
    values,
  );
  const result = await query<AdminOrderRow>(
    `SELECT o.id, o.user_id, u.username, p.nickname, u.phone,
            o.product_id, sp.name AS product_name, o.payment_method, o.quantity,
            o.energy_spent, o.rmb_amount, o.status, o.address_snapshot_json,
            o.created_at, o.updated_at
     FROM shop_orders o
     JOIN users u ON u.id = o.user_id
     LEFT JOIN user_profiles p ON p.user_id = u.id
     LEFT JOIN shop_products sp ON sp.id = o.product_id
     ${whereSql}
     ORDER BY o.created_at DESC
     LIMIT $${idx++} OFFSET $${idx}`,
    [...values, pageSize, (page - 1) * pageSize],
  );

  return {
    items: result.rows.map(mapAdminOrder),
    total: Number.parseInt(count.rows[0]?.count ?? '0', 10),
    page,
    pageSize,
  };
}

export async function getOrderDetailForAdmin(orderId: string) {
  const order = await query<AdminOrderRow & { product_snapshot_json: unknown }>(
    `SELECT o.id, o.user_id, u.username, p.nickname, u.phone,
            o.product_id, sp.name AS product_name, o.payment_method, o.quantity,
            o.energy_spent, o.rmb_amount, o.status, o.address_snapshot_json,
            o.created_at, o.updated_at, o.product_snapshot_json
     FROM shop_orders o
     JOIN users u ON u.id = o.user_id
     LEFT JOIN user_profiles p ON p.user_id = u.id
     LEFT JOIN shop_products sp ON sp.id = o.product_id
     WHERE o.id = $1`,
    [orderId],
  );
  const row = order.rows[0];
  if (!row) return null;
  const events = await query<OrderEventRow>(
    `SELECT id, order_id, event_type, before_status, after_status, note,
            actor_type, actor_id, metadata_json, created_at
     FROM shop_order_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId],
  );
  return {
    ...mapAdminOrder(row),
    productSnapshot: row.product_snapshot_json,
    events: events.rows.map(mapOrderEvent),
  };
}

interface RefundOrderRow {
  id: string;
  user_id: string;
  status: OrderStatus;
  payment_method: string;
  energy_spent: number | null;
  rmb_amount: string | null;
  quantity: number;
  product_id: string;
  product_snapshot_json: unknown;
  out_trade_no: string | null;
}

const REFUND_ORDER_SQL = `SELECT id, user_id, status, payment_method, energy_spent,
            rmb_amount::text AS rmb_amount, quantity, product_id, product_snapshot_json, out_trade_no
     FROM shop_orders`;

export async function updateOrderStatusForAdmin(params: {
  orderId: string;
  status: OrderStatus;
  note?: string;
  adminUserId: string;
}) {
  const before = await getOrderDetailForAdmin(params.orderId);
  if (!before) return null;
  const preview = await query<RefundOrderRow>(`${REFUND_ORDER_SQL} WHERE id = $1`, [params.orderId]);
  const current = preview.rows[0];
  if (!current) return null;
  if (current.status === params.status) return { before, after: before };

  const closing = params.status === 'refunded' || params.status === 'cancelled';
  const shouldRefund = current.status === 'completed' && closing;

  if (shouldRefund && current.payment_method === 'alipay' && Number(current.rmb_amount ?? 0) > 0) {
    if (!current.out_trade_no || !isAlipayConfigured(config.alipay)) {
      return { error: 'refund_failed' as const, message: '支付宝退款未完成，订单状态未改' };
    }
    const refunded = await refundAlipayTrade(config.alipay, {
      outTradeNo: current.out_trade_no,
      refundAmount: formatRmbAmount(Number(current.rmb_amount)),
      outRequestNo: `r${params.orderId.replace(/-/g, '')}`,
      reason: (params.note || '订单退款').slice(0, 80),
    });
    if (!refunded.ok) return { error: 'refund_failed' as const, message: refunded.message };
  }

  if (shouldRefund && current.payment_method === 'energy' && Number(current.energy_spent ?? 0) > 0) {
    await ensureEnergyAccount(current.user_id);
  }

  try {
    await withTransaction(async (q) => {
      const locked = await q<RefundOrderRow>(`${REFUND_ORDER_SQL} WHERE id = $1 FOR UPDATE`, [params.orderId]);
      const row = locked.rows[0];
      if (!row) throw new ShopFlowError('refund_failed', '订单不存在');
      if (row.status === params.status) return;
      const lockClosing = params.status === 'refunded' || params.status === 'cancelled';
      const lockRefund = row.status === 'completed' && lockClosing;
      const lockRelease = row.status === 'pending' && lockClosing;
      if (lockRefund && row.payment_method === 'energy' && Number(row.energy_spent ?? 0) > 0) {
        const changed = await changeEnergyBalance(q, {
          userId: row.user_id,
          amount: Number(row.energy_spent),
          type: 'refund',
          description: `订单退款 ${row.id}`,
          sourceId: `shop:refund:${row.id}`,
        });
        if (!changed.ok) throw new ShopFlowError('refund_failed', '能量退回失败，订单状态未改');
      }
      if (lockRefund || lockRelease) await restoreReservedStock(q, row);
      await q(
        `UPDATE shop_orders SET status = $2, updated_at = NOW() WHERE id = $1`,
        [params.orderId, params.status],
      );
      await writeOrderEvent({
        orderId: params.orderId,
        eventType: 'status_changed',
        beforeStatus: row.status,
        afterStatus: params.status,
        note: params.note,
        actorType: 'admin',
        actorId: params.adminUserId,
      }, q);
    });
  } catch (err) {
    if (err instanceof ShopFlowError) {
      return { error: 'refund_failed' as const, message: err.messageText || '退款未完成，订单状态未改' };
    }
    throw err;
  }

  const after = await getOrderDetailForAdmin(params.orderId);
  if (!after) return null;
  return { before, after };
}
