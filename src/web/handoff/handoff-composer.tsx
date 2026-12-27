import { useId, useRef, useState, type FormEvent } from 'react';
import { Button, Input } from 'antd';
import {
  HANDOFF_MESSAGE_TEXT_LIMIT, handoffSendMessageSchema,
  type HandoffMessage, type HandoffSender, type HandoffSendMessage, type HandoffTicket
} from '../../shared/handoff';
import { submitHandoffMessage } from './handoff-client';

export function HandoffComposer({ sender, ticketId, state, onSent, onTicketChanged, onCarryDraft }: {
  sender: HandoffSender;
  ticketId: string;
  state: HandoffTicket['state'];
  onSent: (message: HandoffMessage) => void;
  onTicketChanged: () => void;
  onCarryDraft?: (text: string) => void;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState('');
  const [delivery, setDelivery] = useState<'idle' | 'sending' | 'uncertain'>('idle');
  const [error, setError] = useState('');
  const lastAttempt = useRef<HandoffSendMessage | null>(null);
  const [attempt, setAttempt] = useState<HandoffSendMessage | null>(null);
  function rememberAttempt(value: HandoffSendMessage | null) {
    lastAttempt.current = value;
    setAttempt(value);
  }
  const recipient = sender === 'customer' ? '发给人工客服' : '发给顾客';
  const waiting = state === 'waiting';
  const pending = delivery === 'sending';

  async function submitAttempt(input: HandoffSendMessage) {
    if (pending) return;
    rememberAttempt(input);
    setDelivery('sending');
    setError('');
    try {
      const result = await submitHandoffMessage(sender, ticketId, input);
      setDelivery('idle');
      if (result.kind === 'sent') {
        rememberAttempt(null);
        onSent(result.message);
        setDraft((current) => (current.trim() === input.text ? '' : current));
      } else if (result.kind === 'client_message_conflict') {
        rememberAttempt(null);
        setError('消息标识已使用，请重新发送。');
      } else {
        onTicketChanged();
        setError('工单状态已变化，请查看最新状态。');
      }
    } catch {
      setDelivery('uncertain');
      setError('暂时无法发送，请重试。');
    }
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (state !== 'in_progress' || pending || !text) return;

    // HTTP 演示也可使用 getRandomValues。网络结果不明时，重试同一正文沿用已提交标识。
    const previous = lastAttempt.current;
    const clientMessageId = previous?.text === text ? previous.clientMessageId :
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const parsed = handoffSendMessageSchema.safeParse({ clientMessageId, text });
    if (!parsed.success) {
      setError(`请输入 ${HANDOFF_MESSAGE_TEXT_LIMIT} 字以内的消息。`);
      return;
    }
    submitAttempt(parsed.data);
  }

  if (state === 'closed') {
    if (!draft.trim()) return null;
    const uncertainAttempt = delivery !== 'idle' && attempt?.text === draft.trim() ? attempt : null;
    return (
      <section className="handoff-draft" aria-label="未发送的人工草稿">
        <strong>人工草稿</strong>
        {uncertainAttempt ? (
          <>
            <p role="status">{pending ? '正在核对人工消息是否已保存…' : '尚未确认上一条人工消息是否已保存。'}</p>
            {/* 工单已结束，沿用旧标识只会回读原记录或收到状态冲突。 */}
            {!pending && (
              <Button
                size="small"
                onClick={() => {
              submitAttempt(uncertainAttempt);
            }}
              >核对发送结果
              </Button>
            )}
          </>
        ) : (
          <>
            <p>{draft}</p>
            {onCarryDraft && <Button size="small" onClick={() => { onCarryDraft(draft); setDraft(''); }}>带入 AI 输入框</Button>}
          </>
        )}
      </section>
    );
  }

  return (
    <form className="handoff-composer" aria-label="人工消息表单" onSubmit={send}>
      <label className="handoff-composer__label" htmlFor={inputId}>{recipient}</label>
      <div className="handoff-composer__row">
        <Input.TextArea
          id={inputId}
          value={draft}
          onChange={(event) => { setDraft(event.target.value); setError(''); }}
          disabled={waiting}
          rows={2}
        />
        <Button type="primary" htmlType="submit" loading={pending} disabled={waiting || pending || !draft.trim()}>发送</Button>
      </div>
      {waiting && <p className="handoff-composer__hint">接单后可以发送消息。</p>}
      {error && <p className="handoff-composer__hint" role="alert">{error}</p>}
    </form>
  );
}
