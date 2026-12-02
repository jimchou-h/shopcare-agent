import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { createRecordingTracer, createTracing, type TraceRecord } from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

function ask(app: ReturnType<typeof buildApp>, question: string) {
  return app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
}

describe('追踪模式配置与导出边界', () => {
  it('langfuse 模式缺凭证时启动失败，错误只提变量名', () => {
    // 只给公钥：不得把已有公钥回显到异常信息里。
    let message = '';
    try {
      createTracing({ mode: 'langfuse', langfuse: { publicKey: 'pk-lf-should-not-leak' } });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('LANGFUSE_SECRET_KEY');
    expect(message).not.toContain('pk-lf-should-not-leak');

    // 环境变量入口同样在启动期失败，而不是等到第一个请求。
    expect(() =>
      loadConfig({ CHAT_MODE: 'preset', TRACE_MODE: 'langfuse' } as NodeJS.ProcessEnv)
    ).toThrow(/LANGFUSE_PUBLIC_KEY/);

    // 拼错的模式直接报错，避免以为开了追踪却没有任何记录。
    expect(() => loadConfig({ TRACE_MODE: 'always' } as NodeJS.ProcessEnv)).toThrow(/TRACE_MODE/);
    // 本地模式不需要任何凭证。
    expect(loadConfig({ TRACE_MODE: 'local' } as NodeJS.ProcessEnv).traceMode).toBe('local');
    // 默认关闭。
    expect(loadConfig({} as NodeJS.ProcessEnv).traceMode).toBeUndefined();
  });

  it('langfuse 模式与本地模式产出同一套阶段字段', async () => {
    const localRecords: TraceRecord[] = [];
    const local = createTracing({
      mode: 'local',
      sink: { record: (record) => localRecords.push(record) }
    });
    const localApp = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer: local.tracer
    });
    await ask(localApp, '换货期限是多久？');
    await localApp.close();

    const exportedRecords: TraceRecord[] = [];
    const exported = createTracing({
      mode: 'langfuse',
      sink: { record: (record) => exportedRecords.push(record) }
    });
    expect(exported.tracer.mode).toBe('langfuse');
    const exportedApp = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer: exported.tracer
    });
    const response = await ask(exportedApp, '换货期限是多久？');
    await exportedApp.close();

    expect(response.headers['x-shopcare-trace-id']).toBeTruthy();
    // 阶段名与关键属性一致，说明两个查看端读的是同一份记录。
    expect(exportedRecords[0]!.spans.map((span) => span.name)).toEqual(
      localRecords[0]!.spans.map((span) => span.name)
    );
    expect(exportedRecords[0]!.spans.find((span) => span.name === 'evidence.decision')?.attributes)
      .toEqual(localRecords[0]!.spans.find((span) => span.name === 'evidence.decision')?.attributes);
  });

  it('导出端报错时业务仍按原契约完成', async () => {
    // 模拟导出超时/队列故障：出口直接抛错，记录侧必须吞掉。
    const tracer = createRecordingTracer({
      sink: {
        record() {
          throw new Error('langfuse export timeout');
        }
      }
    });
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer
    });

    const response = await ask(app, '换货期限是多久？');
    expect(response.statusCode).toBe(200);
    const body = response.json<ChatResponse>();
    expect(body.status).toBe('answered');
    // 诊断 ID 仍然下发，便于事后按 ID 查找（即使这次导出丢了）。
    expect(response.headers['x-shopcare-trace-id']).toBeTruthy();

    await app.close();
  });
});
