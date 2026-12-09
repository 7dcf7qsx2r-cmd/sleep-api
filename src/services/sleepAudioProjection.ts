function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function projectNight(raw: unknown): unknown {
  const night = record(raw);
  if (!night) return raw;
  const fields = record(night.fieldSources) ?? {};
  const source = record(fields.snore)?.source;
  const phonePrimary = night.primarySource === 'phone_motion' || night.primarySource === 'phone_audio';
  const oldSnore = source === 'phone_audio' || (!source && phonePrimary && (night.snoreMinutes != null || night.snoreEvents != null));
  const risks = Array.isArray(fields.breathRisk) ? fields.breathRisk : undefined;
  const knownRisks = risks?.filter((item) => record(item)?.role !== 'phone_audio');
  const oldBreath = knownRisks?.length !== risks?.length || (!risks && phonePrimary && night.suspectedBreathEvents != null);
  if (!oldSnore && !oldBreath) return night;
  return {
    ...night,
    phoneAudio: night.phoneAudio ?? { analysisStatus: 'legacy_heuristic', coveredMs: 0, expectedMs: 0, coverage: 0 },
    legacyPhoneAudio: {
      ...record(night.legacyPhoneAudio),
      ...(oldSnore && (night.snoreEvents != null || night.snoreMinutes != null)
        ? { snoreMinutes: night.snoreMinutes, snoreEvents: night.snoreEvents } : {}),
      ...(oldBreath && night.suspectedBreathEvents != null ? { suspectedBreathEvents: night.suspectedBreathEvents } : {}),
    },
    snoreMinutes: oldSnore ? undefined : night.snoreMinutes,
    snoreEvents: oldSnore ? undefined : night.snoreEvents,
    suspectedBreathEvents: oldBreath ? knownRisks?.length || undefined : night.suspectedBreathEvents,
    fieldSources: {
      ...fields,
      snore: oldSnore ? { source: 'phone_audio', quality: 'legacy_heuristic' } : fields.snore,
      breathRisk: oldBreath ? knownRisks?.length ? knownRisks : undefined : fields.breathRisk,
    },
  };
}

function projectClip(raw: unknown): Record<string, unknown> | null {
  const clip = record(raw);
  if (!clip || typeof clip.id !== 'string') return null;
  // 约束 #11、#19：同步采用元数据白名单，历史推断和候选分数不能成为可信事件。
  const analysisStatus = clip.analysisStatus === 'pending' || clip.analysisStatus === 'unavailable'
    ? clip.analysisStatus : 'legacy_heuristic';
  return {
    id: clip.id,
    sessionId: typeof clip.sessionId === 'string' ? clip.sessionId : '',
    nightDate: typeof clip.nightDate === 'string' ? clip.nightDate : undefined,
    timestamp: typeof clip.timestamp === 'string' ? clip.timestamp : undefined,
    durationMillis: nonNegativeNumber(clip.durationMillis) ?? 0,
    type: 'noise',
    confidence: 0,
    analysisStatus,
    coveredStartMs: nonNegativeNumber(clip.coveredStartMs),
    coveredEndMs: nonNegativeNumber(clip.coveredEndMs),
  };
}

export function projectSleepAudioSyncData(domain: string, data: unknown): unknown {
  if (domain === 'sleep_audio_clips') return Array.isArray(data) ? data.map(projectClip).filter(Boolean) : [];
  if (!Array.isArray(data)) return data;
  if (domain === 'sleep_nights') return data.map(projectNight);
  return data;
}
