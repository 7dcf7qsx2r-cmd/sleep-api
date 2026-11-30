import { z } from 'zod';

const stamp = z.string().max(64).refine((value) => Number.isFinite(Date.parse(value)));
const id = z.string().min(1).max(300);
const memory = z.object({
  id, kind: z.enum(['fact', 'episode', 'preference', 'commitment', 'note', 'pattern', 'relationship']),
  source: z.enum(['chat', 'user', 'dream', 'sleep', 'questionnaire', 'note', 'system']),
  text: z.string().trim().min(1).max(4096),
  salience: z.number().min(0).max(1),
  createdAt: stamp, updatedAt: stamp.optional(), lastUsedAt: stamp.optional(),
  stableKey: id.optional(), pending: z.boolean().optional(), followUpDone: z.boolean().optional(),
  followUpAt: stamp.optional(), tags: z.array(z.string().max(256)).max(20).optional(),
  inactive: z.boolean().optional(), aiEligible: z.boolean().optional(), sourceMessageId: id.optional(), sourceVerified: z.boolean().optional(),
});
const facts = z.object({
  id, ownerId: id, stableKey: id, key: id,
  domain: z.enum(['identity', 'concern', 'sleep', 'vitals', 'behavior', 'preference', 'commitment', 'relationship', 'pattern', 'episode', 'constraint']),
  displayText: z.string().max(8192),
  value: z.union([z.string().max(16_384), z.number(), z.boolean(), z.null()]),
  valueType: z.enum(['string', 'number', 'boolean', 'json']),
  observedAt: stamp, recordedAt: stamp, expiresAt: stamp.optional(),
  version: z.number().int().positive(),
  aiEligible: z.boolean(), archived: z.boolean().optional(),
  unit: z.string().max(128).optional(), contentHash: z.string().max(256).optional(),
  salience: z.number().min(0).max(1), confidence: z.enum(['high', 'medium', 'low']),
  source: z.object({
    type: z.enum(['questionnaire', 'checkin', 'device', 'chat_user', 'chat_tool', 'memory_explicit', 'memory_inferred', 'attribution', 'system_inferred', 'user_edit']),
    refType: z.string().max(64).optional(), refId: id.optional(), label: z.string().max(256).optional(),
  }),
});

const memoryState = z.object({
  entries: z.array(memory).max(3000),
  deletedIds: z.array(id).max(50_000),
  contextCutoffAt: stamp.optional(),
  clearedAt: stamp.optional(),
});
const factState = z.object({
  facts: z.array(facts).max(25_000),
  deletedIds: z.array(id).max(50_000),
  version: z.number().int().positive(),
});
const legacyMemories = z.array(memory).max(3000);
const chatMessages = z.array(z.object({
  role: z.enum(['user', 'ai', 'tool', 'date']),
  text: z.string().max(100_000).optional(),
}).passthrough()).max(200);

export const memoryPrivateDomains = ['user_memory', 'user_facts', 'chat_messages', 'consult_summaries'] as const;

export function isMemoryPrivateDomain(domain: string): boolean {
  return memoryPrivateDomains.some((item) => item === domain);
}

export function isValidMemorySyncData(domain: string, data: unknown): boolean {
  if (domain === 'user_memory') return memoryState.safeParse(data).success || legacyMemories.safeParse(data).success;
  if (domain === 'user_facts') return factState.safeParse(data).success;
  if (domain === 'chat_messages') return chatMessages.safeParse(data).success;
  return true;
}

function oldRows<T>(schema: z.ZodType<T>, source: unknown): T[] {
  if (!Array.isArray(source)) return [];
  return source.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function memoryParts(data: unknown) {
  if (Array.isArray(data)) return { entries: oldRows(memory, data), deletedIds: [] as string[], contextCutoffAt: undefined, clearedAt: undefined };
  const raw = data as Partial<z.infer<typeof memoryState>> | null;
  return {
    entries: oldRows(memory, raw?.entries),
    deletedIds: oldRows(id, raw?.deletedIds),
    contextCutoffAt: stamp.safeParse(raw?.contextCutoffAt).data,
    clearedAt: stamp.safeParse(raw?.clearedAt).data,
  };
}

function timestamp(value?: string): number {
  return Date.parse(value ?? '') || 0;
}

function newer(a: { aiEligible?: boolean }, b: { aiEligible?: boolean }, delta: number): boolean {
  if (delta !== 0) return delta > 0;
  if ((a.aiEligible === false) !== (b.aiEligible === false)) return a.aiEligible === false;
  return JSON.stringify(a) > JSON.stringify(b);
}

function compareMemoryEntries(a: z.infer<typeof memory>, b: z.infer<typeof memory>): number {
  const tie = (entry: z.infer<typeof memory>) => JSON.stringify(
    [entry.id, entry.text, entry.kind, entry.source, entry.salience, entry.pending === true],
  );
  return timestamp(a.updatedAt ?? a.createdAt) - timestamp(b.updatedAt ?? b.createdAt)
    || Number(a.aiEligible === false) - Number(b.aiEligible === false)
    || Number(Boolean(a.inactive)) - Number(Boolean(b.inactive))
    || Number(Boolean(a.followUpDone)) - Number(Boolean(b.followUpDone))
    || tie(a).localeCompare(tie(b));
}

export function memoryForLegacyClient(data: unknown): unknown {
  return memoryParts(data).entries.filter((entry) => entry.aiEligible !== false && !entry.inactive
    && !(entry.source === 'chat' && entry.kind === 'episode'));
}

export function mergeMemorySyncData(domain: string, stored: unknown, incoming: unknown): unknown {
  if (domain === 'user_memory') {
    const before = memoryParts(stored);
    const after = memoryParts(incoming);
    const deleted = new Set([...before.deletedIds, ...after.deletedIds]);
    const clearedAt = timestamp(before.clearedAt) >= timestamp(after.clearedAt) ? before.clearedAt : after.clearedAt;
    const merged = new Map<string, z.infer<typeof memory>>();
    for (const entry of [...before.entries, ...after.entries]) {
      const key = entry.stableKey ? `memory.stable.${entry.stableKey}` : `memory.id.${entry.id}`;
      const savedAt = entry.kind === 'note' && !entry.pending ? timestamp(entry.updatedAt ?? entry.createdAt) : timestamp(entry.createdAt);
      if (!entry.pending && timestamp(clearedAt) >= savedAt) deleted.add(key);
      if (deleted.has(key)) continue;
      const local = merged.get(key);
      if (!local || compareMemoryEntries(entry, local) > 0) merged.set(key, entry);
    }
    const entries = [...merged.values()].filter((entry) => !entry.inactive).sort((a, b) => (b.salience + (b.pending ? 0.2 : 0)) - (a.salience + (a.pending ? 0.2 : 0))
      || timestamp(b.createdAt) - timestamp(a.createdAt) || a.id.localeCompare(b.id));
    for (const evicted of entries.slice(120)) {
      if (!evicted.stableKey) deleted.add(`memory.id.${evicted.id}`);
    }
    return {
      entries: [...entries.slice(0, 120), ...[...merged.values()].filter((entry) => entry.inactive)],
      deletedIds: [...deleted].sort(),
      clearedAt,
      contextCutoffAt: timestamp(before.contextCutoffAt) >= timestamp(after.contextCutoffAt)
        ? before.contextCutoffAt : after.contextCutoffAt,
    };
  }
  if (domain === 'user_facts') {
    const before = stored as Partial<z.infer<typeof factState>> | null;
    const after = incoming as Partial<z.infer<typeof factState>> | null;
    const deleted = new Set([...oldRows(id, before?.deletedIds), ...oldRows(id, after?.deletedIds)]);
    const merged = new Map<string, z.infer<typeof facts>>();
    for (const fact of [...oldRows(facts, before?.facts), ...oldRows(facts, after?.facts)]) {
      if (fact.stableKey.startsWith('memory.') || fact.domain === 'constraint') continue;
      if (deleted.has(fact.stableKey) || deleted.has(fact.id)) continue;
      const local = merged.get(fact.stableKey);
      if (after?.version === 1 && before?.version === 2 && local?.aiEligible === false && fact.aiEligible) continue;
      if (!local || newer(fact, local, timestamp(fact.recordedAt) - timestamp(local.recordedAt) || fact.version - local.version)) {
        merged.set(fact.stableKey, fact);
      }
    }
    return { facts: [...merged.values()], deletedIds: [...deleted].sort(), version: 2 };
  }
  return incoming;
}
