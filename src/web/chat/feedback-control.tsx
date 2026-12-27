import { ChatIcon } from './chat-icon';
import { useEffect, useRef, useId, useState } from 'react';
import { Button } from 'antd';
import { feedbackResponseSchema, type FeedbackReason } from '../../shared/feedback';

const reasons: Array<{ value: FeedbackReason; label: string }> = [
  { value: 'off_topic', label: '答非所问' }, { value: 'incorrect', label: '信息有误' },
  { value: 'incomplete', label: '回答不完整' }, { value: 'unresolved', label: '没有解决' },
  { value: 'other', label: '其他' }
];

/** 状态属于单条回复；凭据只保存在页面内存。 */
export function FeedbackControl({ token }: { token: string }) {
  const groupId = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<FeedbackReason>();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<'recorded' | 'unavailable' | 'conflict' | 'error'>();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (open) panel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);

  async function submit() {
    if (!reason || pending) return;
    setPending(true);
    setResult(undefined);
    try {
      const response = await fetch('/api/chat/feedback', {
        method: 'POST',
headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ feedbackToken: token, reason })
      });
      if (response.ok) {
        const parsed = feedbackResponseSchema.safeParse(await response.json());
        setResult(parsed.success ? 'recorded' : 'error');
      } else if (response.status === 404) setResult('unavailable');
      else if (response.status === 409) setResult('conflict');
      else setResult('error');
    } catch { setResult('error'); }
    finally { setPending(false); }
  }
  if (result === 'recorded') return <span className="feedback-result" role="status"><ChatIcon name="check" />已收到反馈</span>;
  if (result === 'conflict') return <span role="status">这条回复已记录其他反馈</span>;
  if (result === 'unavailable') return <span role="status">这条回复已无法评价</span>;

  return (
    <>
      <button
        type="button"
        className="feedback-toggle"
        ref={trigger}
        disabled={pending}
        aria-expanded={open}
        aria-controls={open ? groupId : undefined}
        onClick={() => setOpen(!open)}
      >
        <ChatIcon name="thumb" size={16} />未解决
      </button>
      {open && (
        <fieldset className="feedback-panel" id={groupId} ref={panel} disabled={pending}>
          <legend>这条回复有什么问题？</legend>
          <button
            className="feedback-close"
            type="button"
            aria-label="取消"
            onClick={() => { setOpen(false); trigger.current?.focus(); }}
          >
            <ChatIcon name="close" />
          </button>
          <div className="feedback-options">
            {reasons.map(({ value, label }) => (
              <label key={value}>
                <input type="radio" name={groupId} value={value} checked={reason === value} onChange={() => setReason(value)} />
                <span>{reason === value && <ChatIcon name="check" size={15} />}{label}</span>
              </label>
            ))}
          </div>
          {result === 'error' && <p role="status">反馈提交失败，请重试。</p>}
          <div className="feedback-action">
            <small><ChatIcon name="shield" size={16} />仅记录原因和诊断信息，不含聊天内容。30 天后不可查，运行中最迟再过 24 小时清理。</small>
            <Button
              type="primary"
              disabled={!reason || pending}
              loading={pending}
              onClick={() => {
              submit();
            }}
            >提交反馈
            </Button>
          </div>
        </fieldset>
      )}
    </>
  );
}
