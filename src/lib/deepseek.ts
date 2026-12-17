import { config } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface DeepSeekCallOptions {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  requireComplete?: boolean;
  fallback: string;
}

export interface DeepSeekCallResult {
  text: string;
  isFallback: boolean;
  latencyMs: number;
  failure?: 'timeout' | 'http' | 'empty' | 'incomplete' | 'invalid_response' | 'connection';
  completion?: { finish: 'stop' | 'length' | 'other' | 'unknown'; tokens?: number };
}

export async function callDeepSeek(options: DeepSeekCallOptions): Promise<DeepSeekCallResult> {
  const start = Date.now();
  const {
    messages,
    temperature = 0.8,
    maxTokens = 600,
    timeoutMs = 20_000,
    fallback,
  } = options;

  if (!config.deepseekApiKey || options.signal?.aborted) {
    return { text: fallback, isFallback: true, latencyMs: Date.now() - start };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  // #5 手机切回原版时中止生成，仍保留服务端自己的超时上限。
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  // #1 #5 结构化生成只记录固定的失败类别。通用聊天不改变请求参数或返回字段。
  let completion: DeepSeekCallResult['completion'];
  const fail = (failure: DeepSeekCallResult['failure']): DeepSeekCallResult => ({
    text: fallback, isFallback: true, latencyMs: Date.now() - start,
    ...(options.requireComplete && { failure: controller.signal.aborted ? 'timeout' : failure, completion }),
  });

  try {
    const response = await fetch(config.deepseekApiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.deepseekApiKey}`,
      },
      body: JSON.stringify({
        model: config.deepseekModel,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal,
    });

    if (!response.ok) {
      console.warn(`[DeepSeek] HTTP ${response.status}`);
      return fail('http');
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      usage?: { completion_tokens?: number };
    };
    const choice = data?.choices?.[0];
    if (options.requireComplete) {
      const reason = choice?.finish_reason;
      const tokens = data?.usage?.completion_tokens;
      completion = {
        finish: reason === 'stop' || reason === 'length' ? reason : reason == null ? 'unknown' : 'other',
        tokens: typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : undefined,
      };
      if (reason != null && reason !== 'stop') return fail('incomplete');
      if (typeof choice?.message?.content !== 'string') return fail('invalid_response');
    }
    const text = signal.aborted ? fallback : choice?.message?.content?.trim() || fallback;
    if (options.requireComplete && (!text || text === fallback)) return fail('empty');

    return {
      text,
      isFallback: !text || text === fallback,
      latencyMs: Date.now() - start,
      ...(options.requireComplete && { completion }),
    };
  } catch (err) {
    // #8 响应解析异常有可能带出模型原文，日志只记录类型。
    if (!options.requireComplete) console.warn('[DeepSeek] error:', err instanceof Error ? err.name : 'unknown');
    return fail(err instanceof SyntaxError ? 'invalid_response' : 'connection');
  } finally {
    // #8 fetch 返回响应头时响应体可能还在传输，直到读取结束才解除超时。
    clearTimeout(timeoutId);
  }
}
