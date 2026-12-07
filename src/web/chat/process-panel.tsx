import { useState } from 'react';
import { Button, Tag, Typography } from 'antd';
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
export function ProcessPanel({ process }: { process: TurnProcess }) {
  const [open, setOpen] = useState(false);
  const total = process.stages.reduce((sum, entry) => sum + (entry.durationMs ?? 0), 0);
  // 摘要优先展示服务端整轮耗时；没有时退回阶段实测之和，绝不显示 0 ms。
  const summaryDuration = process.totalMs ?? (total > 0 ? total : undefined);
  const status = process.endedStatus ?? 'running';

  return (
    <div className="process-panel" data-testid="process-panel">
      <div className="process-panel__bar">
        <Button
          type="text"
          size="small"
          className="process-panel__toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? '收起处理流程' : '查看处理流程'}
          <span className="process-panel__duration">{formatDuration(summaryDuration)}</span>
        </Button>
        <Tag className="process-panel__status" data-testid="process-status">
          {STATUS_TEXT[status] ?? status}
        </Tag>
      </div>

      {open && (
        <div className="process-panel__body" data-testid="process-stages">
          <ol className="process-timeline">
            {process.stages.map((entry) => (
              <li key={entry.sequence} className={`process-step process-step--${entry.status}`}>
                <span className="process-step__index mono">{String(entry.sequence + 1).padStart(2, '0')}</span>
                <span className="process-step__label">
                  {entry.label}
                  {entry.fallback && <span className="process-step__fallback">回退</span>}
                </span>
                <span className="process-step__status">{STATUS_TEXT[entry.status] ?? entry.status}</span>
                <span className="process-step__time mono">{formatDuration(entry.durationMs)}</span>
              </li>
            ))}
          </ol>
          <div className="process-panel__meta">
            {process.firstTokenMs !== undefined && (
              <span>首字 {formatDuration(process.firstTokenMs)}</span>
            )}
            {process.totalMs !== undefined && <span>整轮 {formatDuration(process.totalMs)}</span>}
            <span className="process-panel__trace">
              Trace <code data-testid="trace-id">{process.traceId}</code>
            </span>
            <Button
              type="link"
              size="small"
              className="process-panel__copy"
              onClick={() => void navigator.clipboard?.writeText(process.traceId)}
            >
              复制 Trace ID
            </Button>
          </div>
        </div>
      )}
      {!open && <Typography.Text type="secondary" className="process-panel__hint">阶段耗时为服务端实测</Typography.Text>}
    </div>
  );
}
