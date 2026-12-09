import { createHash } from 'node:crypto';

export const ONTOLOGY_SCHEMA_VERSION = 1;
export const ONTOLOGY_VERSION = '1.0.0';

type OntologyEntry = {
  id: string;
  kind: 'concept' | 'metric' | 'window' | 'source_policy' | 'intent' | 'action' | 'consult_state';
  label: string;
  description: string;
  examples?: readonly string[];
  consumers?: readonly string[];
};

const companion = ['Android 小眠 Tab'];
const entries = [
  { id: 'sleep.night', kind: 'concept', label: '睡眠夜', description: '按睡眠记录日期归属的一夜，其字段分别保留可用性及来源。', consumers: companion },
  { id: 'consult.session', kind: 'concept', label: '睡眠咨询', description: '具有案 ID、状态、版本和待答题的咨询。', consumers: companion },
  { id: 'sleep.score.average', kind: 'metric', label: '平均睡眠评分', description: '在查询区间内对存在有效评分的睡眠夜取平均，输出样本数。', consumers: companion },
  { id: 'recent_sleep_dates', kind: 'window', label: '最近睡眠日', description: '按睡眠记录日期向前取连续日历窗口。缺测日保留在窗口内。', examples: ['最近七天'], consumers: companion },
  { id: 'sleep_display', kind: 'source_policy', label: '聊天睡眠记录来源', description: '沿用 App 已合成的睡眠夜和字段有效性，保持设备与日记来源区分。', consumers: companion },
  { id: 'companionship', kind: 'intent', label: '陪伴与倾听', description: '回应情绪、生活话题或倾听请求。', examples: ['先听我讲一会儿'], consumers: companion },
  { id: 'education', kind: 'intent', label: '知识解惑', description: '回答概念、机制和通用知识。', examples: ['为什么做梦醒来就忘？'], consumers: companion },
  { id: 'assessment', kind: 'intent', label: '个人睡眠评估', description: '用户请求分析自己的睡眠困扰或继续已有的专业咨询。', consumers: companion },
  { id: 'consult.control', kind: 'intent', label: '咨询控制', description: '用户明确要求暂停、恢复、总结或结束指定咨询。', consumers: companion },
  { id: 'sleep.query', kind: 'intent', label: '查询本人睡眠', description: '用户主动请求统计或查看自己的睡眠记录。', examples: ['查一下最近七天睡得怎么样'], consumers: companion },
  { id: 'dream.interpret_request', kind: 'intent', label: '请求解梦', description: '用户主动请求解读具体梦境。', examples: ['帮我解读这个梦'], consumers: companion },
  { id: 'unknown', kind: 'intent', label: '意图待确认', description: '根据本轮和可用上下文仍无法确定用户要做什么。', consumers: companion },
  { id: 'consult.pause', kind: 'action', label: '暂停咨询', description: '暂停当前进行中的咨询，保留案和待答题。', consumers: companion },
  { id: 'consult.resume', kind: 'action', label: '恢复咨询', description: '恢复明确指向且仍有效的暂停咨询。', consumers: companion },
  { id: 'consult.finish', kind: 'action', label: '结束咨询', description: '按现有咨询结案流程结束目标咨询。', consumers: companion },
  { id: 'consult.summarize', kind: 'action', label: '总结咨询', description: '根据当前咨询给出阶段性小结。', consumers: companion },
  { id: 'sleep.summary', kind: 'action', label: '查询最近七天睡眠', description: '从本账号睡眠记录计算最近七天的只读统计。', consumers: companion },
  { id: 'dream.interpret', kind: 'action', label: '打开解梦面板', description: '打开解梦工具，用户可再填写梦境内容。', consumers: companion },
  { id: 'consult.active', kind: 'consult_state', label: '进行中的咨询', description: '保留待答题及案例事实，支持明确暂停。', consumers: companion },
  { id: 'consult.paused', kind: 'consult_state', label: '已暂停的咨询', description: '保留原咨询，可由用户明确恢复。', consumers: companion },
  { id: 'consult.closed', kind: 'consult_state', label: '已结束的咨询', description: '咨询已结案，可回看已有记录。', consumers: companion },
] satisfies readonly OntologyEntry[];

const definition = {
  schemaVersion: ONTOLOGY_SCHEMA_VERSION,
  ontologyVersion: ONTOLOGY_VERSION,
  entries,
};
const checksum = createHash('sha256').update(JSON.stringify(definition)).digest('hex');

export function getOntologyCatalog() {
  return { ...definition, checksum };
}
