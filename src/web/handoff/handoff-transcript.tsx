import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import type { HandoffMessage, HandoffMessageHistory } from '../../shared/handoff';
import { readHandoffMessageHistory } from './handoff-history-client';
import { HandoffMessages } from './handoff-messages';

const SNAPSHOT_MESSAGE_LIMIT = 50;

interface HandoffTranscriptProps {
  ticketId: string;
  liveMessages?: readonly HandoffMessage[];
  onSessionExpired?: () => void;
  onReadHistory?: () => void;
}

/** 当前工单复用 SSE 消息。打开旧工单时按当前会话读取只读记录。 */
export function HandoffTranscript(props: HandoffTranscriptProps) {
  return <TranscriptPages key={props.ticketId} {...props} />;
}

function TranscriptPages({ ticketId, liveMessages, onSessionExpired, onReadHistory }: HandoffTranscriptProps) {
  const [page, setPage] = useState<HandoffMessageHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(liveMessages === undefined);
  const [expired, setExpired] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const isLive = liveMessages !== undefined;

  const fetchPage = useCallback((before?: number) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    readHandoffMessageHistory(ticketId, controller.signal, before).then((result) => {
      if (controller.signal.aborted) return;
      if (result.kind === 'session_required') {
        setPage(null);
        setExpired(true);
        onSessionExpired?.();
        return;
      }
      setPage((previous) => (before === undefined || !previous ? result.page : {
        messages: [...result.page.messages, ...previous.messages],
        nextCursor: result.page.nextCursor
      }));
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
  }, [onSessionExpired, ticketId]);

  function load(before?: number) {
    setLoading(true);
    setFailed(false);
    fetchPage(before);
  }

  const [initial, setInitial] = useState({ isLive, onSessionExpired });
  if (initial.isLive !== isLive || initial.onSessionExpired !== onSessionExpired) {
    setInitial({ isLive, onSessionExpired });
    if (!isLive) {
      setLoading(true);
      setFailed(false);
    }
  }
  useEffect(() => {
    if (!isLive) fetchPage();
    return () => requestRef.current?.abort();
  }, [isLive, fetchPage]);

  if (expired) return <p role="status">演示会话已失效。</p>;
  if (!isLive && !page) { return failed ? (
    <div role="alert">暂时无法读取人工消息。 <Button size="small" onClick={() => { load(); }}>重试</Button></div>
  ) : <p role="status">正在读取人工消息…</p>; }

  const storedMessages = page?.messages ?? [];
  const messagesById = new Map(storedMessages.map((message) => [message.messageId, message]));
  for (const message of liveMessages ?? []) messagesById.set(message.messageId, message);
  const messages = [...messagesById.values()].sort((left, right) => left.sequence - right.sequence);
  let before: number | null = null;
  if (page) before = page.nextCursor;
  else if (liveMessages && liveMessages.length >= SNAPSHOT_MESSAGE_LIMIT) {
    before = liveMessages[0]?.sequence ?? null;
  }

  return (
    <>
      {before !== null && (
        <Button
          size="small"
          className="handoff-transcript__earlier"
          loading={loading}
          onClick={() => {
          onReadHistory?.();
          load(before);
        }}
        >
          更早的人工消息
        </Button>
      )}
      {failed && <p role="alert">暂时无法读取更早的人工消息，请重试。</p>}
      {messages.length ? <HandoffMessages messages={messages} /> : !isLive && <p>暂无人工消息。</p>}
    </>
  );
}
