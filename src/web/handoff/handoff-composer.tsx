import { useId, useRef, useState, type FormEvent } from 'react';
import { Button, Input } from 'antd';
import {
  HANDOFF_MESSAGE_TEXT_LIMIT, handoffSendMessageSchema,
  type HandoffMessage, type HandoffSender, type HandoffSendMessage
} from '../../shared/handoff';
import { submitHandoffMessage } from './handoff-client';

export function HandoffComposer({ sender, ticketId, waiting, onSent, onTicketChanged }: {
  sender: HandoffSender;
  ticketId: string;
  waiting: boolean;
  onSent: (message: HandoffMessage) => void;
  onTicketChanged: () => void;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const lastAttempt = useRef<HandoffSendMessage | null>(null);
  const recipient = sender === 'customer' ? '发给人工客服' : '发给顾客';

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (waiting || pending || !text) return;

    // HTTP 演示也可使用 getRandomValues。网络结果不明时，重试同一正文沿用已提交标识。
    const previous = lastAttempt.current;
    const clientMessageId = previous?.text === text ? previous.clientMessageId :
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const parsed = handoffSendMessageSchema.safeParse({ clientMessageId, text });
    if (!parsed.success) {
      setError(`请输入 ${HANDOFF_MESSAGE_TEXT_LIMIT} 字以内的消息。`);
      return;
    }

    lastAttempt.current = parsed.data;
    setPending(true);
    setError('');
    try {
      const result = await submitHandoffMessage(sender, ticketId, parsed.data);
      if (result.kind === 'sent') {
        lastAttempt.current = null;
        onSent(result.message);
        setDraft((current) => current === draft ? '' : current);
      } else if (result.kind === 'client_message_conflict') {
        lastAttempt.current = null;
        setError('消息标识已使用，请重新发送。');
      } else {
        onTicketChanged();
        setError('工单状态已变化，请查看最新状态。');
      }
    } catch {
      setError('暂时无法发送，请重试。');
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="handoff-composer" aria-label="人工消息表单" onSubmit={(event) => void send(event)}>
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
