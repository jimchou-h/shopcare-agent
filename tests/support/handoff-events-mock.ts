import { vi } from 'vitest';

/** 模拟浏览器的 EventSource 数据边界，页面仍使用真实的事件订阅与处理逻辑。 */
export function mockHandoffEventSources() {
  const connections = new Set<EventSourceMock>();

  class EventSourceMock extends EventTarget {
    readonly CLOSED = 2;
    readyState = 1;

    constructor(readonly url: string) {
      super();
      connections.add(this);
    }

    close() {
      this.readyState = this.CLOSED;
      connections.delete(this);
    }
  }

  vi.stubGlobal('EventSource', EventSourceMock);
  return {
    emit(event: unknown) {
      for (const connection of connections) {
        connection.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
      }
    }
  };
}
