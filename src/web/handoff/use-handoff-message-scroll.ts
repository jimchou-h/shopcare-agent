import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

const NEAR_BOTTOM_PX = 48;

/** 新人工消息只在阅读位置靠近底部时自动跟随。翻阅旧消息时由顾客决定何时跳转。 */
export function useHandoffMessageScroll(
  scrollRef: RefObject<HTMLElement | null>, ticketId?: string, latestSequence?: number
) {
  const [showNewMessages, setShowNewMessages] = useState(false);
  const nearBottom = useRef(true);
  const previous = useRef<{ ticketId?: string; sequence?: number }>({});

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    nearBottom.current = element.scrollHeight - element.clientHeight - element.scrollTop <= NEAR_BOTTOM_PX;
    if (nearBottom.current) setShowNewMessages(false);
  }, [scrollRef]);

  const jumpToLatest = useCallback(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    nearBottom.current = true;
    setShowNewMessages(false);
  }, [scrollRef]);

  const holdPosition = useCallback(() => {
    // 点开历史面板会增加内容高度，浏览器未必因此派发滚动事件。
    nearBottom.current = false;
  }, []);

  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { ticketId, sequence: latestSequence };
    if (latestSequence === undefined) {
      if (last.ticketId !== ticketId) setShowNewMessages(false);
      return;
    }
    if (last.ticketId === ticketId && last.sequence !== undefined && latestSequence <= last.sequence) return;
    if (nearBottom.current) jumpToLatest();
    else setShowNewMessages(true);
  }, [jumpToLatest, latestSequence, ticketId]);

  return { onScroll, showNewMessages, jumpToLatest, holdPosition };
}
