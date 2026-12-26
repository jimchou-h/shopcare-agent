import { ChatIcon } from './chat-icon';
import { FeedbackControl } from './feedback-control';
import { useEffect, useLayoutEffect, useState } from 'react';
import { Button } from 'antd';
import type { ChatResponse } from '../../shared/chat';
import { SourceList } from '../exchange/exchange-message';

type PolicyResponse = Extract<ChatResponse, { status: 'answered' | 'multi_policy' | 'insufficient_evidence' }>;

const REVEAL_INTERVAL_MS = 20;
const MAX_REVEAL_STEPS = 30;

/** 只逐步显示已收到的 SSE 正文。合批送达的终态也等正文显示完再补上出处。 */
export function PolicyReply({
  feedbackToken,
  response,
  streamedAnswer = '',
  modeLabel,
  draftRevision,
  onClearDraft,
  onScrollToLatest,
  onCancel
}: {
  feedbackToken?: string;
  response?: PolicyResponse;
  streamedAnswer?: string;
  modeLabel?: string;
  draftRevision?: number;
  onClearDraft: (revision?: number) => void;
  onScrollToLatest: () => void;
  onCancel: () => void;
}) {
  const [visibleCount, setVisibleCount] = useState(0);
  const characters = Array.from(streamedAnswer);
  const step = Math.max(2, Math.ceil(characters.length / MAX_REVEAL_STEPS));
  const reducedMotion = typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const end = reducedMotion ? characters.length : Math.min(characters.length, Math.max(step, visibleCount));

  useEffect(() => {
    if (end === characters.length) return;
    const timer = window.setTimeout(() => setVisibleCount(end + step), REVEAL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [end, step, characters.length]);

  const final = end === characters.length ? response : undefined;
  useLayoutEffect(() => {
    if (end > 0) onScrollToLatest();
  }, [end, onScrollToLatest]);
  useEffect(() => {
    if (final && draftRevision !== undefined) onClearDraft(draftRevision);
  }, [final, draftRevision, onClearDraft]);

  const answeredItems = final?.status === 'multi_policy'
    ? final.items.filter((item) => item.status === 'answered')
    : [];
  const sources = final?.status === 'answered'
    ? final.sources ?? [final.source]
    : [...new Map(answeredItems.map(({ source }) => [source.id, source])).values()];
  const caveats = final?.status === 'multi_policy'
    ? final.items.flatMap((item) => (item.status === 'answered' ? [] : [`关于「${item.label}」，${item.message}`]))
    : [];
  let answer = characters.slice(0, end).join('');
  if (final?.status === 'answered') {
    answer = final.answer;
  } else if (final?.status === 'insufficient_evidence') {
    answer = final.message;
  } else if (final?.status === 'multi_policy' && !streamedAnswer) {
    // 未收到正文流的旧服务仍可用终态组成同一段答复。
    answer = [...new Map(answeredItems.map(({ answer: itemAnswer, source }) => [
      `${source.id}\u0000${itemAnswer.replace(/\s+/gu, '')}`,
      itemAnswer.trim()
    ])).values()].join('');
  }
  const testId = !final ? 'assistant-pending' : {
    answered: 'assistant-answer', multi_policy: 'multi-policy', insufficient_evidence: 'insufficient'
  }[final.status];
  return (
    <div className="policy-reply" data-testid={testId} aria-busy={!final}>
      {answer || final ? (
        <>
          <p className="policy-reply__text" data-testid={final?.status === 'insufficient_evidence' ? 'insufficient-message' : 'answer-text'}>
            {[answer, ...caveats].join('')}
          </p>
          {final?.status === 'answered' && final.supportMessage && (
            <p className="policy-reply__support" data-testid="support-message">{final.supportMessage}</p>
          )}
        </>
      ) : (
        <p className="policy-reply__waiting" data-testid="pending-stage" role="status">正在生成回复…</p>
      )}
      {!response && <Button className="policy-reply__cancel" size="small" type="text" onClick={onCancel}>取消</Button>}
      {(sources.length > 0 || modeLabel || feedbackToken) && final && (
        <div className="policy-reply__footer">
          {sources.length > 0 && (
            <details className="policy-sources" data-testid={final.status === 'answered' ? 'answer-source' : 'multi-sources'}>
              <summary><ChatIcon name="book" size={16} />{sources.every((source) => source.kind === 'product') ? '商品资料' : '政策依据'}<ChatIcon name="down" size={14} /></summary>
              <SourceList sources={sources} />
            </details>
          )}
          {feedbackToken && <FeedbackControl token={feedbackToken} />}
          {modeLabel && <span className="answer-mode" data-testid="answer-mode">{modeLabel}</span>}
        </div>
      )}
    </div>
  );
}
