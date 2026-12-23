/**
 * BR #4: only an audited staff action issues proof of ownership. A MAC, a Wi-Fi
 * acknowledgement, the app's registry and a vendor upload are never credentials.
 * BR #5/#6: use the existing per-side grant and its time boundary. Do not replace
 * any grant (including imported grants) or change the vendor's device identity.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { query, withTransaction, type SqlQuery } from '../db/client.js';
import { writeAdminAuditLog } from '../modules/admin/audit.js';
import { privacyHash } from './rateLimit.js';
import type { RadarVendorType } from './radar.js';

export interface BrTarget { mac: string; radarNumber: 1 }
export class BrError extends Error {
  constructor(readonly status: 400 | 403 | 409, readonly code: string, message: string) {
    super(message);
  }
}

interface Snapshot {
  user_id: string | null;
  bound_at: Date | null;
  br_grant_id: string | null;
  product: RadarVendorType;
  revision: string | null;
  expires_at: Date | null;
  time_stamp: Date | null;
  online: number | null;
}

// #4: one consistent read, with both source and receipt time inside this grant.
// Exclude clocks in the future. Staff can see the uplink even before a grant.
async function snapshot(t: BrTarget, q: SqlQuery): Promise<Snapshot> {
  const { rows } = await q<Snapshot>(
    `SELECT b.user_id, b.bound_at, b.br_grant_id, COALESCE(v.device_type,'unknown') AS product,
            a.revision, CASE WHEN a.expires_at > clock_timestamp() THEN a.expires_at END AS expires_at,
            r.time_stamp, r.online
     FROM (SELECT $1::text AS mac, $2::int AS radar_number) t
     LEFT JOIN radar_device_bindings b USING (mac, radar_number)
     LEFT JOIN radar_vendor_identity v USING (mac)
     LEFT JOIN radar_br_activations a USING (mac, radar_number)
     LEFT JOIN radar_realtime_latest r ON r.mac=t.mac AND r.radar_number=t.radar_number
       AND r.time_stamp <= clock_timestamp()
       AND (b.bound_at IS NULL OR (r.updated_at >= b.bound_at AND r.time_stamp >= b.bound_at))`,
    [t.mac, t.radarNumber],
  );
  return rows[0]!;
}

function freshness(s: Snapshot) {
  const age = s.time_stamp ? Date.now() - s.time_stamp.getTime() : Infinity;
  return {
    online: (s.online === 1 || s.online === 2) && age >= 0 && age < 180_000,
    lastSeenAt: s.time_stamp?.toISOString() ?? null,
  };
}

function managesGrant(s: Snapshot) {
  return s.br_grant_id !== null || s.product === 'thin_mattress';
}

function own(s: Snapshot, user: string) {
  return s.user_id === user && managesGrant(s) && s.product !== 'radar';
}

function adminView(t: BrTarget, s: Snapshot) {
  return {
    ...t, ...freshness(s), product: s.product, bound: s.user_id !== null,
    boundAt: s.bound_at?.toISOString() ?? null,
    canRevoke: s.user_id ? managesGrant(s) : s.expires_at !== null,
    activeCodeExpiresAt: s.expires_at?.toISOString() ?? null,
    // Ignore new telemetry but reject an operation from an old browser tab.
    revision: privacyHash(JSON.stringify([t.mac, t.radarNumber, s.revision, s.user_id, s.bound_at, s.product])),
  };
}

export async function brAdminStatus(t: BrTarget) {
  return adminView(t, await snapshot(t, query));
}

export async function brStatus(t: BrTarget, user: string) {
  const s = await snapshot(t, query);
  // #4: do not advertise a device, its owner, or its online state to strangers.
  if (!own(s, user)) return { ...t, state: 'unbound', online: false, boundAt: null, lastSeenAt: null };
  return { ...t, state: 'bound', ...freshness(s), boundAt: s.bound_at!.toISOString() };
}

function newCode(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const raw = Array.from(randomBytes(16), (n) => alphabet[n & 31]).join('');
  return raw.match(/.{4}/g)!.join('-');
}

function digest(t: BrTarget, code: string) {
  const raw = code.toUpperCase().replace(/[-\s]/g, '');
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(raw)) throw invalidCode();
  return privacyHash('br-activation:' + t.mac + ':' + t.radarNumber + ':' + raw);
}

function invalidCode() {
  return new BrError(400, 'invalid_code', '激活码无效、已使用或已过期，请检查后重试或联系售后。');
}

// BR #4: audit operations must be correlatable without storing the Wi-Fi MAC.
function auditDevice(t: BrTarget): string {
  return privacyHash('br-device:' + t.mac + ':' + t.radarNumber);
}

function checkReason(reason: string) {
  // #4: reject grouped/copied codes, MACs and pasted credentials before the
  // transaction. Do not echo the offending text in the response or audit.
  const compact = reason.normalize('NFKC').toUpperCase().replace(/[\s\-‐‑‒–—]/g, '');
  const credentials = /(?:bearer\s|authorization|cookie|password|passwd|passphrase|secret|token|jwt|api[ _-]?key|private[ _-]?key|pwd\s*[:=]|密码|验证码|口令|密钥|私钥|令牌|https?:\/\/|eyJ[\w-]+\.[\w-]+)/i;
  if (/[0-9A-HJKMNP-TV-Z]{16}/.test(compact) || /[0-9A-F]{12}/.test(compact.replace(/:/g, ''))
    || credentials.test(reason.normalize('NFKC'))) {
    throw new BrError(400, 'invalid_input', '核验说明请只填写核验方式和简短工单号，请勿填写设备地址或凭据。');
  }
}

// #4: lock even if neither the grant nor an activation exists yet. A hash
// collision only serializes unrelated writes; SQL still matches the full key.
function mutate<T>(t: BrTarget, run: (q: SqlQuery, current: Snapshot) => Promise<T>, user?: string) {
  return withTransaction(async (q) => {
    if (user) {
      const { rows } = await q(
        "SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [user],
      );
      if (!rows.length) throw new BrError(403, 'user_required', '请重新登录后再绑定设备。');
    }
    const key = [t.mac, t.radarNumber];
    await q("SELECT pg_advisory_xact_lock(hashtext('br-binding'),hashtext($1))", [key.join(':')]);
    await q('SELECT 1 FROM radar_device_bindings WHERE mac=$1 AND radar_number=$2 FOR UPDATE', key);
    return run(q, await snapshot(t, q));
  });
}

async function invalidate(q: SqlQuery, t: BrTarget) {
  await q(
    `INSERT INTO radar_br_activations(mac,radar_number) VALUES ($1,$2)
     ON CONFLICT (mac,radar_number) DO UPDATE
     SET revision=gen_random_uuid(), code_digest=NULL, expires_at=NULL`, [t.mac, t.radarNumber]);
}

export async function brAdminChange(
  t: BrTarget, actor: string, operation: 'issue' | 'revoke', revision: string, reason: string,
) {
  checkReason(reason);
  return mutate(t, async (q, current) => {
    const before = adminView(t, current);
    if (revision !== before.revision) throw new BrError(409, 'stale_revision', '设备状态已变化，请刷新后重试。');
    const target = [t.mac, t.radarNumber];
    let code: string | undefined;
    if (operation === 'issue') {
      if (current.product === 'radar') throw new BrError(409, 'wrong_device_kind', '设备为生物雷达，不能签发薄床垫激活码。');
      if (before.bound) throw new BrError(409, 'already_bound', '此床侧已绑定，须先核验原绑定并解除。');
      code = newCode();
      await q(
        `INSERT INTO radar_br_activations(mac, radar_number, code_digest, expires_at)
         VALUES ($1,$2,$3,clock_timestamp() + INTERVAL '15 minutes')
         ON CONFLICT (mac,radar_number) DO UPDATE
         SET code_digest=EXCLUDED.code_digest, expires_at=EXCLUDED.expires_at, revision=gen_random_uuid()`,
        [...target, digest(t, code)],
      );
    } else {
      if (!before.canRevoke) throw new BrError(409, 'wrong_device_kind', '此床侧没有可撤销的薄床垫授权或有效激活码。');
      if (before.bound) await q('DELETE FROM radar_device_bindings WHERE mac=$1 AND radar_number=$2', target);
      await invalidate(q, t);
    }
    const after = adminView(t, await snapshot(t, q));
    await writeAdminAuditLog({
      adminUserId: actor, action: 'br.' + operation, resourceType: 'br_mattress', resourceId: auditDevice(t),
      before: { revision, bound: before.bound },
      after: { reason, expiresAt: after.activeCodeExpiresAt, bound: after.bound },
    }, q);
    return code ? { ...after, code, expiresAt: after.activeCodeExpiresAt } : after;
  });
}

export async function brConfirm(t: BrTarget, user: string, code: string) {
  return mutate(t, async (q, current) => {
    // #6: a same-account retry after a lost response preserves bound_at.
    if (own(current, user)) return { ...t, state: 'bound' };
    if (current.user_id || current.product === 'radar') throw invalidCode();
    const key = [t.mac, t.radarNumber];
    const { rows } = await q<{ code_digest: string }>(
      `SELECT code_digest FROM radar_br_activations
       WHERE mac=$1 AND radar_number=$2 AND expires_at>clock_timestamp() FOR UPDATE`, key);
    const expected = rows[0]?.code_digest;
    if (!expected || !timingSafeEqual(Buffer.from(expected), Buffer.from(digest(t, code)))) throw invalidCode();
    // Round up to JS Date precision: a transfer must never include an earlier sample.
    const grant = await q(
      `INSERT INTO radar_device_bindings(mac,radar_number,user_id,bound_at,br_grant_id)
       VALUES ($1,$2,$3,date_trunc('milliseconds',clock_timestamp())+INTERVAL '1 millisecond',gen_random_uuid())
       ON CONFLICT DO NOTHING RETURNING bound_at`, [...key, user]);
    if (!grant.rows.length) throw invalidCode();
    await invalidate(q, t);
    await auditUser(q, t, user, 'bind');
    return { ...t, state: 'bound' };
  }, user);
}

export async function brDelete(t: BrTarget, user: string) {
  return mutate(t, async (q, current) => {
    if (current.user_id === user && managesGrant(current)) {
      await q('DELETE FROM radar_device_bindings WHERE mac=$1 AND radar_number=$2 AND user_id=$3',
        [t.mac, t.radarNumber, user]);
      await invalidate(q, t);
      await auditUser(q, t, user, 'unbind');
    }
    // Deleting a local stale entry must never invalidate another user's grant or code.
    return { ...t, state: 'unbound' };
  }, user);
}

function auditUser(q: SqlQuery, t: BrTarget, user: string, event: 'bind' | 'unbind') {
  return writeAdminAuditLog({
    adminUserId: null, action: 'br.' + event, resourceType: 'br_mattress',
    resourceId: auditDevice(t), after: { subject: privacyHash('br-user:' + user) },
  }, q);
}
