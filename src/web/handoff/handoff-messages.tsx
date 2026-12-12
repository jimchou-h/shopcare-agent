import type { HandoffMessage } from '../../shared/handoff';

export function HandoffMessages({ messages }: { messages: readonly HandoffMessage[] }) {
  if (messages.length === 0) return null;
  return (
    <ol className="handoff-messages" aria-label="人工消息">
      {messages.map((message) => (
        <li className={`handoff-message handoff-message--${message.sender}`} key={message.messageId}>
          <div className="handoff-message__body">
            <span className="handoff-message__sender">{message.sender === 'agent' ? '人工客服' : '顾客'}</span>
            <p>{message.text}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}
