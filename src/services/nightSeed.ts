import { withTransaction, type SqlQuery } from '../db/client.js';
import type { OwnerRef } from '../lib/owner.js';
import { addCivilDays, sleepNightDate } from '../utils/civilDate.js';
import { getBlob, upsertBlob } from './dataBlob.js';

// #1 / #9 只接受现有的事件编号，种子由服务端确定。客户端的图案与原话不入账。
const SEEDS = [
  'seal_bottle', 'night_post_seed', 'three_spoon_seed', 'last_lamp_seed', 'tenon_seed',
  'stable_stone_seed', 'unread_drawer_seed', 'shoulder_seed', 'loop_mute_seed', 'self_recess_seed',
  'anger_cool_seed', 'empty_bowl_seed', 'meet_hourglass_seed', 'breath_fold_seed', 'window_star_seed',
  'late_pardon_seed', 'list_corner_seed', 'earplug_sea_seed', 'standin_hug_seed', 'regret_box_seed',
  'warm_pulse_seed', 'rush_slow_seed', 'dream_tag_seed', 'half_sentence_seed', 'moon_cup_seed',
  'stress_archive_seed', 'peer_lamp_seed', 'thought_cage_seed', 'bedside_dock_seed', 'night_receipt_seed',
] as const;

// #9 复用账号数据的迁移、注销和备份。此域故意不进入 SYNC_DOMAINS，
// 只能由下面的事务写入，不接受旧版种袋全量同步的覆盖。
const DOMAIN = 'night_seed_ledger_v2';
type Claim = { kind: 'claim'; nightDate: string; eventId: string };
type Plant = { kind: 'plant'; nightDate: string; eventId: string; plotIndex: number; requestId: string };
type Receipt = {
  nightDate: string;
  eventId: string;
  seedId: string;
  status: 'stored' | 'planted';
  plotIndex?: number;
  requestId?: string;
  legacy?: boolean;
};
type Ledger = Record<string, Receipt>;

// #9 老客户端没有时间戳，当前起床日和前一日晚间都可能属于同一次入夜。
// 返回旧凭证而不再创建可消费的新版库存，旧客户端仍用原种袋扣种。
async function legacyReceipt(owner: OwnerRef, nightDate: string, q: SqlQuery): Promise<Receipt | undefined> {
  const blob = await getBlob(owner, 'garden_seeds', q);
  type LegacyAct = { nightDate: string; eventId: string; seedId: string };
  const bag = blob?.data as { nightActs?: Record<string, LegacyAct>; inventory?: Record<string, number> } | null;
  const acts = Object.values(bag?.nightActs ?? {});
  const act = acts.find((a) => a?.nightDate === nightDate)
    ?? acts.find((a) => a?.nightDate === addCivilDays(nightDate, -1));
  if (!act || !/^E(0[1-9]|[12]\d|30)$/.test(act.eventId)
    || SEEDS[Number(act.eventId.slice(1)) - 1] !== act.seedId) return;
  return {
    nightDate, eventId: act.eventId, seedId: act.seedId, legacy: true,
    status: (bag?.inventory?.[act.seedId] ?? 0) > 0 ? 'stored' : 'planted',
  };
}

async function unlockSeed(owner: OwnerRef, seedId: string, q: SqlQuery) {
  const blob = await getBlob(owner, 'sleep_atlas', q);
  const atlas = (blob?.data ?? {}) as Record<string, unknown>;
  if (atlas[seedId]) return;
  const entry = {
    seedId, unlockedAt: new Date().toISOString(), timesPlanted: 0, timesHarvested: 0,
    totalSeEarned: 0, stagesSeen: ['seed'], sourceEvent: '入夜仪式',
  };
  const result = await upsertBlob(owner, 'sleep_atlas', blob?.version ?? 0, { ...atlas, [seedId]: entry }, q);
  if (!result.ok) throw new Error('night_seed_atlas_conflict');
}

/** #9 / #10 同一账号的第一次写入也要串行。背包数量由 stored 收据派生，播种只影响该张收据。 */
export async function nightSeedTransaction(owner: OwnerRef, action?: Claim | Plant, now = new Date()) {
  return withTransaction(async (q) => {
    const identity = await q<{ created_at: Date }>(
      owner.ownerType === 'guest'
        ? 'SELECT created_at FROM guest_sessions WHERE id = $1 AND merged_to_user_id IS NULL FOR UPDATE'
        : 'SELECT created_at FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
      [owner.ownerId],
    );
    if (!identity.rows.length) return { error: 'inactive_session' } as const;
    const blob = await getBlob(owner, DOMAIN, q);
    const receipts = (blob?.data ?? {}) as Ledger;
    if (!action) return { receipts: Object.values(receipts) } as const;

    const { nightDate, eventId } = action;
    const existing = receipts[nightDate];
    let receipt: Receipt;
    if (action.kind === 'claim') {
      if (existing) return { receipt: existing, alreadyClaimed: true } as const;
      const seedId = SEEDS[Number(eventId.slice(1)) - 1];
      if (!seedId || !/^E(0[1-9]|[12]\d|30)$/.test(eventId)) return { error: 'invalid_event' } as const;
      const current = sleepNightDate(now);
      // #7 离线收据可以跨夜补交，拒绝未来和不存在的日期。
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nightDate) || nightDate > current ||
        (owner.ownerType === 'user' && nightDate < sleepNightDate(identity.rows[0].created_at))
        || addCivilDays(nightDate, 0) !== nightDate) {
        return { error: 'invalid_night' } as const;
      }
      const old = await legacyReceipt(owner, nightDate, q);
      if (old) return { receipt: old, alreadyClaimed: true } as const;
      receipt = { nightDate, eventId, seedId, status: 'stored' };
      await unlockSeed(owner, seedId, q);
    } else {
      if (!existing || existing.eventId !== eventId) return { error: 'missing_seed' } as const;
      if (existing.status === 'planted') return { receipt: existing } as const;
      receipt = { ...existing, status: 'planted', plotIndex: action.plotIndex, requestId: action.requestId };
    }
    const result = await upsertBlob(owner, DOMAIN, blob?.version ?? 0, { ...receipts, [nightDate]: receipt }, q);
    if (!result.ok) throw new Error('night_seed_write_conflict');
    return { receipt, alreadyClaimed: false } as const;
  });
}
