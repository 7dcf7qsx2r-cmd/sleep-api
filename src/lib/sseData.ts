/** Read complete SSE data events while bounding any unfinished event. */
export async function* readSseData(body: ReadableStream<Uint8Array>, limit = 512 * 1024): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let event: string[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (!line) {
          if (event.length) yield event.join('\n');
          event = [];
          size = 0;
        } else if (line.startsWith('data:')) {
          const field = line.slice(5).replace(/^ /, '');
          size += field.length;
          if (size > limit) throw new Error('sse_event_too_large');
          event.push(field);
        }
        newline = pending.indexOf('\n');
      }
      if (pending.length > limit) throw new Error('sse_line_too_large');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
