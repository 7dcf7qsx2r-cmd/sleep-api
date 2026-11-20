import { getCurrentPlan } from './plans.js';
import { getNightStatus } from './nightMonitor.js';
import { getWakeSchedule } from './wakeSchedules.js';

export async function getCbtiRuntime(userId: string) {
  const current = await getCurrentPlan(userId);
  if (!current.plan) return { ...current, runtime: null };
  const [night, wakeSchedule] = await Promise.all([getNightStatus(userId), getWakeSchedule(userId)]);
  const plan = current.plan;
  return { ...current, runtime: {
    planId: plan.planId, cycleId: plan.cycleId, revision: plan.version, timeZone: 'Asia/Shanghai', serverNow: new Date().toISOString(),
    status: plan.status, track: plan.track, planDay: plan.planDay, effectiveWakeAnchor: plan.wakeAnchor,
    pendingWakeAnchor: plan.pendingWakeAnchor, earliestBedTime: plan.earliestBedTime,
    nightDate: night?.nightDate ?? null, nightWindow: night?.window ?? null,
    deviceRoles: plan.devices, reminder: night, wakeSchedule, featureFlags: current.flags,
  } };
}
