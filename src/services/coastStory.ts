import { z } from 'zod';
import { callDeepSeek } from '../lib/deepseek.js';

// #1 #4 与端上「月光海岸」和「海边邮局」同序。只让模型改写当夜的细节，保留章节事件和小屋物件。
const chapters = [
  { event: '在海岸初遇一只白爪橘猫，心里唤它小橘。', motif: '白爪', line: '你在心里叫它小橘，它把两只白爪并在了一起。' },
  { event: '你和橘猫在退潮的沙地找到一枚空的白贝壳。', motif: '贝壳', line: '小橘的爪尖旁，半埋着一枚白贝壳。' },
  { event: '橘猫跟你回了小屋，睡进藤椅。', motif: '藤椅', line: '小橘在藤椅上转了两圈，慢慢卧下来。' },
  { event: '你把蓝边水碗洗净，给猫盛水。', motif: '蓝边', line: '小橘一低头，碗里那圈蓝边就晃了起来。' },
  { event: '面包房最后出炉的面包一路暖到家。', motif: '面包', line: '小橘凑过来，闻了闻纸袋里温热的面包。' },
  { event: '你把旧海图折成纸帆船，放在窗台。', motif: '海图', line: '小橘按住海图的一角，正好帮你压平了折痕。' },
  { event: '你轻轻唤猫的名字，它用额头蹭了蹭你。', motif: '额头', line: '你轻轻叫了一声小橘，手心里就多了个暖烘烘的额头。' },
  { event: '旧毛衣铺在藤椅上，成了猫窝里的软垫。', motif: '毛衣', line: '小橘把鼻尖埋进毛衣的袖口。' },
  { event: '你和猫隔着薄雾听渡船缓缓靠岸。', motif: '渡船', line: '渡船在雾里轻轻靠岸，小橘的一只耳朵转向了码头。' },
  { event: '你从小镇照相馆带回一张从海上拍的小屋旧照。', motif: '照片', line: '小橘的胡子扫过照片，正好拂到了小屋的窗沿。' },
  { event: '邻居送来的梨在锅里煨出清甜。', motif: '梨', line: '梨的甜香飘到了窗边，小橘也动了动鼻子。' },
  { event: '你把一片磨圆的海玻璃放进灯光里。', motif: '海玻璃', line: '光透过海玻璃，落在小橘的白爪上。' },
  { event: '你在明信片上给远方的人画回家的路。', motif: '明信片', line: '小橘用爪子压住明信片，你画的那条路刚好拐到门口。' },
  { event: '你和猫回到小屋，发现这里已经像家。', motif: '家', line: '小橘先你一步跨过门槛，你们到家了。' },
  { event: '邮递员打开旧红邮筒，把里面的一片银杏叶夹进海边邮局的簿子。', motif: '银杏叶', line: '小橘的鼻尖挨着簿子，那片银杏叶像一把小小的扇子。' },
  { event: '你用宽口玻璃罐收进潮声，寄给远方麦田边的朋友。', motif: '玻璃罐', line: '你把玻璃罐侧向大海，小橘把耳朵也侧了过来。' },
  { event: '你在寄件纸的一角盖上猫爪印样子的纪念邮戳。', motif: '邮戳', line: '小橘把白爪放在那枚邮戳旁，纸上和纸外各有一朵梅花。' },
  { event: '渡船带来一只蓝信封，里面有一幅从船舷望见的海岸画。', motif: '蓝信封', line: '你从蓝信封里抽出一幅画，小橘的胡子恰好碰到画里的海岸。' },
  { event: '你在画纸的灯塔顶戳一个小孔，举到灯前透光，把画回寄给船上的人。', motif: '灯塔', line: '你把画举到灯前，纸上的灯塔亮了，小橘抬起了头。' },
  { event: '你回想当初在窗台的陶盆里种下种子，如今枝头已慢慢长出一枚花苞，尚未开放。', motif: '种子', line: '你还记得种子落进土里的那天，小橘的爪尖也沾了一点泥。' },
  { event: '窗台上第一朵白花开了。你给小屋写一封信，从门上的铜信口投进去，安静收尾。', motif: '白花', line: '小橘守着初开的白花，你给这间小屋写了一封信。' },
] as const;
export const COAST_CHAPTER_COUNT = chapters.length;
const places = { light: '灯塔听海', rain: '小屋听雨' };
const place = z.enum(['light', 'rain']);

// #5 只收进度与场景。便签、健康资料、自选猫名及任意自由文本都不在协议中。
export const coastStoryRequest = z.object({
  chapter: z.number().int().min(1).max(COAST_CHAPTER_COUNT),
  place,
  visits: z.number().int().min(0).max(9999),
  lastPlace: place.optional(),
}).strict();
type Input = z.infer<typeof coastStoryRequest>;

const instructions = [
  '你是小眠，写一篇适合成人听着入睡的「月光海岸」连载。简体中文，第二人称，句子短，节奏从容。用能听见、摸到的小细节，不讲道理。',
  '只写今夜的事件。前情已经发生，至多轻轻呼应一次。把今夜的场景自然融进故事，可以从那里回想稍早的事。不要预告下一夜，不写章节号和到访次数。',
  '同行的是一只白爪橘猫，正文称它小橘。标题和明信片只用景物或猫的动作，不能出现名字。',
  '第一段落入场景，中间三段写一件小事，末段让事情安稳结束，声音慢慢淡下去。不要悬念、惊吓、问句、指令、强制选择、医疗建议、睡眠效果承诺或读者的现实经历。',
  '只输出七行。每行必须以指定标签开头，标签后直接写内容。内容仅用简体汉字、中文逗号和句号，不写额外的序号、冒号、引号、字数或解释。避开必须、应该、回复、点击、解锁这些词。不写读者的个人信息。',
  '【题】四至十字的标题。',
  '【卡】二十至四十字的次晨明信片，用清晨的景物写出昨夜留下的一点痕迹。标题和明信片都不用小橘这个名字。',
  '【一】【二】【三】【四】【五】分别标出五段正文，每段一个标签，段内不换行。每段六句，每句约十五至十六字，含标点每段约九十五字。五段合计约四百七十五字，必须在四百至六百字之间。末段也要保持相同篇幅。',
  '每段围绕一个细微动作，写出起始、变化和停歇，穿插近处的触感与远处的声音。',
  '一段的篇幅和语气示例，仅供参考，请另写内容。你拈起桌布的一角，慢慢把它抚平。布面晒过太阳，摸起来有一点点脆。小橘把下巴搁了上来。刚抚平的地方，又多了一道软软的褶子。远处一阵潮水推上岸来。你把手收回膝头，留那道褶子陪它待着。',
].join('\n');
const labels = ['题', '卡', '一', '二', '三', '四', '五'];

// #1 与端上使用相同的字符范围，不把提问、要求做选择、疗效承诺或未完待续的内容交给朗读器。
const plainText = z.string().trim()
  .regex(/^[\u3400-\u9fff，。、；：…“”「」《》— ]+$/)
  .regex(/[\u3400-\u9fff]/)
  .refine(line => !/必须|应该|请选择|做出选择|二选一|点击|回复|解锁|未完待续|下回分解|药物|服药|诊断|治愈|保证入睡|一定能睡|失眠症|自杀|死亡/.test(line.replaceAll(' ', '')))
  // #5 邮局故事不朗读可识别的联系方式或长串中文号码。
  .refine(line => !/手机号码?|电话号码?|身份证号|验证码|微信号|银行卡号|电子邮箱|收件地址|[零〇幺一二三四五六七八九]{7,}/.test(line.replace(/[ ，。、；：—]/g, '')));
const segment = plainText.pipe(z.string().min(40).max(160));
const draft = z.object({
  title: plainText.pipe(z.string().min(2).max(16)),
  segments: z.tuple([segment, segment, segment, segment, segment]),
  postcard: plainText.pipe(z.string().min(6).max(60)),
}).strict();

// #5 仅从三个约定字段提取长度。不得记录原文、未知键、供应商错误消息或任意模型返回值。
function measureDraft(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { title, segments, postcard } = value as Record<string, unknown>;
  const count = (line: unknown) => typeof line === 'string' ? line.trim().length : undefined;
  return {
    title: count(title), postcard: count(postcard),
    segmentCount: Array.isArray(segments) ? segments.length : undefined,
    segments: Array.isArray(segments) ? segments.slice(0, 5).map(count) : undefined,
  };
}

export async function generateCoastStory(
  input: Input, signal: AbortSignal, complete = callDeepSeek,
): Promise<z.infer<typeof draft> | null> {
  return (await checkCoastStory(input, signal, complete)).content;
}

// #1 #5 实测与接口使用同一条生成和验收路径。失败原因供本机验证，接口不返回模型原文或诊断信息。
export async function checkCoastStory(input: Input, signal: AbortSignal, complete = callDeepSeek) {
  if (signal.aborted) return { status: 'cancelled', content: null };
  const night = chapters[input.chapter - 1];
  if (!night) return { status: 'invalid_chapter', content: null };
  // #4 #5 向模型提供固定梗概与场景词，避免透传请求、账户标识或精确到访次数。
  const context = [
    input.chapter >= 15 && '本篇在月光海岸的海边邮局展开。信件只写虚构的景物和小事，不填寄件人、收件人的姓名、地址和联系方式。',
    input.chapter > 1 && '前情为' + chapters[input.chapter - 2].event,
    input.lastPlace && '上次在' + places[input.lastPlace],
    '今夜在' + places[input.place] + (input.visits > 0 ? '，有熟悉感。' : '。'),
    '今夜写' + night.event + '正文中须出现「' + night.motif + '」和「小橘」。',
    // #1 #4 每一章有一句固定正文，其余场景细节由模型创作。整篇仍须一次校验通过。
    '依次输出【题】【卡】【一】【二】【三】【四】【五】，每个标签只用一次。五段正文每段约九十五字。第三段围绕这句话展开，原样写入一次，不加引号，不重复这一动作：' + night.line,
  ].filter(Boolean).join('\n');
  try {
    const result = await complete({
      messages: [{ role: 'system', content: instructions }, { role: 'user', content: context }],
      requireComplete: true,
      temperature: 0.72,
      maxTokens: 1200,
      timeoutMs: 22_000,
      signal,
      fallback: '',
    });
    // #1 #4 整篇通过才下发，绝不从残缺结果拼接片段或替换端上原版。
    if (signal.aborted) return { status: 'cancelled', content: null };
    const { completion } = result;
    if (result.isFallback) return { status: 'provider_fallback', content: null, failure: result.failure, completion };
    const raw = result.text.trim();
    // #1 仅接受完整的七项或完整的旧 JSON。可忽略空行，绝不截取、拼接或补写任何一段。
    let value: unknown;
    if (raw.startsWith('{') || raw.startsWith('```')) {
      const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
      try { value = JSON.parse(fenced?.[1] ?? raw); }
      catch { return { status: 'invalid_json', content: null, completion }; }
    } else {
      let lines: string[];
      if (/[【】]/.test(raw)) {
        // #1 七个标签能独立确定边界。即使模型漏写换行，仍须按顺序各出现一次，且没有前言。
        const parts = raw.split(/【([^【】]*)】/);
        if (parts[0] || parts.length !== 2 * labels.length + 1 || labels.some((label, i) => parts[i * 2 + 1] !== label)) {
          return { status: 'invalid_labels', content: null, completion };
        }
        lines = labels.map((_, i) => parts[i * 2 + 2].trim());
      } else {
        lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (lines.length !== 7) return { status: 'invalid_line_count', content: null, lineCount: lines.length, completion };
      }
      if (lines.some(line => /[“”「」]|^(?:标题|明信片|正文|第[一二三四五]段)\s*[：:]/.test(line))) {
        return { status: 'invalid_line_format', content: null, completion };
      }
      const [title, postcard, ...segments] = lines;
      value = { title, postcard, segments };
    }
    const lengths = measureDraft(value);
    const parsed = draft.safeParse(value);
    if (!parsed.success) {
      // #5 诊断只记录协议中的字段位置和错误类别，绝不带出模型原文或多余键名。
      const fields = parsed.error.issues.slice(0, 6).map(issue => {
        const [key, index] = issue.path;
        const field = key === 'segments' || key === 'postcard' || key === 'title' ? key : 'root';
        const reason = issue.code === 'custom' ? 'blocked_text'
          : issue.code === 'invalid_string' ? 'invalid_characters' : issue.code;
        return { field, index: typeof index === 'number' ? index : undefined, reason };
      });
      return { status: 'invalid_fields', content: null, fields, lengths, completion };
    }
    const { title, segments, postcard } = parsed.data;
    const story = segments.join('');
    if (story.length < 400 || story.length > 600) {
      return { status: 'invalid_length', content: null, chars: story.length, lengths, completion };
    }
    if (new Set(segments).size !== 5) return { status: 'duplicate_segment', content: null, completion };
    // #4 灯塔和白花在前篇也可能出现，邮局章节还应包含本章写信、绘画或投递的具体动作。
    if (!story.includes(night.motif) || (input.chapter === 19 && !/[纸寄画]/.test(story))
      || (input.chapter === 21 && !/[信写]/.test(story))) {
      return { status: 'missing_motif', content: null, completion };
    }
    if (!story.includes('小橘') || title.includes('小橘') || postcard.includes('小橘')) {
      return { status: 'invalid_cat_name', content: null, completion };
    }
    return { status: 'ok', content: parsed.data, chars: story.length, lengths, completion };
  } catch {
    return { status: 'provider_error', content: null };
  }
}
