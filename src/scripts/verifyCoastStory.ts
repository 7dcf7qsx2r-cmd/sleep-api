import { pathToFileURL } from 'node:url';
import { config } from '../config.js';
import { callDeepSeek } from '../lib/deepseek.js';
import { checkCoastStory, coastStoryRequest, COAST_CHAPTER_COUNT } from '../services/coastStory.js';

// #1 实测会产生模型费用。必须显式选择章节，所有参数先验完再请求，不自动重试。
export async function verifyCoastStory(selection: string | undefined, complete = callDeepSeek) {
  const selected = selection === 'all'
    ? Array.from({ length: COAST_CHAPTER_COUNT }, (_, i) => i + 1)
    : (selection ?? '').split(',').map(value => /^\d+$/.test(value) ? Number(value) : NaN);
  const inputs = coastStoryRequest.array().safeParse(selected.map(chapter => ({
    chapter, visits: chapter - 1,
    place: chapter % 2 ? 'light' : 'rain',
    lastPlace: chapter === 1 ? undefined : chapter % 2 ? 'rain' : 'light',
  })));
  if (new Set(selected).size !== selected.length || !inputs.success) {
    console.error(`须显式设置 COAST_LIVE_CHAPTERS 为 1 至 ${COAST_CHAPTER_COUNT} 的不重复章号（逗号分隔）或 all。每章发起一次付费模型请求。`);
    return false;
  }
  if (!config.deepseekApiKey.trim()) {
    console.error('缺少 DEEPSEEK_API_KEY，未发起请求。');
    return false;
  }

  // #4 #5 仅用预设场景逐章串行验证，不读用户数据、不接数据库、不打印故事、提示词、地址或凭据。
  let passed = 0;
  for (const input of inputs.data) {
    const { chapter, place } = input;
    const start = Date.now();
    const { status, content, chars, fields, lengths, failure, lineCount, completion } =
      await checkCoastStory(input, new AbortController().signal, complete);
    if (content) passed++;
    console.log(JSON.stringify({
      chapter, place, status, chars, fields, lengths, lineCount, failure, completion, elapsedMs: Date.now() - start,
    }));
  }
  console.log(JSON.stringify({ passed, total: inputs.data.length }));
  return passed === inputs.data.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!await verifyCoastStory(process.env.COAST_LIVE_CHAPTERS)) process.exitCode = 1;
}
