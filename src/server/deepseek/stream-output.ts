import { z } from 'zod';

const MAX_FRAME_CHARS = 32_768;
const MAX_RECORD_CHARS = 8_192;
const MAX_RECORD_COUNT = 24;

const completionChunkSchema = z.object({
  model: z.unknown().optional(),
  usage: z.unknown().optional(),
  choices: z.array(z.object({
    delta: z.object({ content: z.string().nullish() }).optional(),
    finish_reason: z.string().nullish()
  })).max(1)
});

/** 只把已到齐的 JSON 行交给上层。SSE 帧与模型记录都可能跨网络分块。 */
export async function readCompletionRecords(
  body: ReadableStream<Uint8Array>,
  onRecord: (value: unknown) => void
): Promise<{ model?: unknown; usage?: unknown }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let frames = '';
  let records = '';
  let finish: string | undefined;
  let complete = false;
  let recordCount = 0;
  let model: unknown;
  let usage: unknown;

  function emitRecord(line: string): void {
    if (!line.trim()) {
      return;
    }
    recordCount += 1;
    if (line.length > MAX_RECORD_CHARS || recordCount > MAX_RECORD_COUNT) {
      throw new SyntaxError('Invalid policy record');
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // 单个不合规记录不影响同一回复的其他完整记录。
      return;
    }
    onRecord(value);
  }

  function consumeFrame(line: string): void {
    if (!line.startsWith('data:')) {
      return;
    }
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      if (finish !== 'stop') throw new SyntaxError('Incomplete policy response');
      complete = true;
      return;
    }
    const chunk = completionChunkSchema.parse(JSON.parse(data));
    model = chunk.model ?? model;
    usage = chunk.usage ?? usage;
    const choice = chunk.choices[0];
    finish = choice?.finish_reason ?? finish;
    records += choice?.delta?.content ?? '';
    const boundary = records.lastIndexOf('\n');
    if (boundary >= 0) {
      const lines = records.slice(0, boundary).split('\n');
      records = records.slice(boundary + 1);
      lines.forEach(emitRecord);
    }
    if (records.length > MAX_RECORD_CHARS) {
      throw new SyntaxError('Invalid policy record');
    }
  }

  try {
    while (!complete) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      frames += decoder.decode(value, { stream: true });
      let boundary = frames.indexOf('\n');
      while (boundary >= 0 && !complete) {
        if (boundary > MAX_FRAME_CHARS) {
          throw new SyntaxError('Invalid completion frame');
        }
        consumeFrame(frames.slice(0, boundary));
        frames = frames.slice(boundary + 1);
        boundary = frames.indexOf('\n');
      }
      if (frames.length > MAX_FRAME_CHARS) {
        throw new SyntaxError('Invalid completion frame');
      }
    }
    if (!complete) {
      throw new SyntaxError('Incomplete policy response');
    }
    emitRecord(records);
    return { model, usage };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
