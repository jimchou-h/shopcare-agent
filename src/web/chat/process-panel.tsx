import { ChatIcon } from './chat-icon';
import { useState } from 'react';
import { formatDuration, type TurnProcess } from './stream-decoder';

const STATUS_TEXT: Record<string, string> = {
  completed: '已完成',
  running: '进行中',
  failed: '失败',
  cancelled: '已取消',
  disconnected: '连接中断',
  completed_turn: '本轮完成'
};

/** 每轮可折叠的真实处理流程：阶段来自服务端事件，耗时为实测值。 */
export function ProcessPanel({ process, rail = false }: { process: TurnProcess; rail?: boolean }) {
  const [open, setOpen] = useState(rail);
  // 能力路由覆盖其它阶段，由 Trace 保留；页面只展示可单独读的步骤。
  const steps = process.stages.filter((entry) => entry.stage !== 'chat.route');
  const longest = Math.max(1, ...steps.map((entry) => entry.durationMs ?? 0));
  const firstToken = formatDuration(process.firstTokenMs);
  const summaryDuration = formatDuration(process.totalMs);
  const status = process.endedStatus ?? 'running';

  return (
    <div className="process-panel" data-testid="process-panel">
      <button
        type="button"
        className="process-panel__bar"
        aria-label={open ? '收起处理流程' : '查看处理流程'}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="process-panel__title"><ChatIcon name="pulse" />处理流程</span>
        {!open && summaryDuration && <span className="process-panel__duration">总耗时 {summaryDuration}</span>}
        <span className="process-panel__status" data-status={status} data-testid="process-status">
          {STATUS_TEXT[status] ?? status}
        </span>
        <ChatIcon name="down" size={15} />
      </button>

      {open && (
        <div className="process-panel__body" data-testid="process-stages">
          {(firstToken || summaryDuration) && (
            <div className="process-timing">
              {firstToken && <span>首字 {firstToken}</span>}
              {summaryDuration && <span>总耗时 {summaryDuration}</span>}
            </div>
          )}
          <ol className="process-timeline">
            {steps.map((entry, index) => (
              <li key={entry.sequence} className={`process-step process-step--${entry.status}`}>
                <span className="process-step__index" aria-hidden="true">
                  {entry.status === 'completed' ? <ChatIcon name="check" size={16} /> : String(index + 1).padStart(2, '0')}
                </span>
                <span className="process-step__label">
                  {entry.label}
                  {entry.fallback && <span className="process-step__fallback">回退</span>}
                </span>
                {entry.durationMs !== undefined && (
                  <span className="stage-time" title="与本轮耗时最长的阶段对比" aria-hidden="true">
                    <i style={{ width: `${(entry.durationMs / longest) * 100}%` }} />
                  </span>
                )}
                <span className="process-step__status">{STATUS_TEXT[entry.status] ?? entry.status}</span>
                <span className="process-step__time mono">{formatDuration(entry.durationMs)}</span>
              </li>
            ))}
          </ol>
          <div className="process-panel__meta">
            <span className="process-panel__trace">
              Trace <code data-testid="trace-id">{process.traceId}</code>
            </span>
            <button
              type="button"
              className="process-panel__copy"
              aria-label="复制 Trace ID"
              title="复制 Trace ID"
              onClick={() => void navigator.clipboard?.writeText(process.traceId)}
            >
              <ChatIcon name="copy" size={16} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
