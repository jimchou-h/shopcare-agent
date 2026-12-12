// @vitest-environment jsdom
import { useRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { useHandoffMessageScroll } from '../src/web/handoff/use-handoff-message-scroll';

function Transcript({ latest }: { latest: number }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { onScroll, showNewMessages, jumpToLatest, holdPosition } = useHandoffMessageScroll(scrollRef, 'HT-current', latest);
  return (
    <>
      <button onClick={holdPosition}>查看较早记录</button>
      <div role="log" ref={scrollRef} onScroll={onScroll}>人工消息 {latest}</div>
      {showNewMessages && <button onClick={jumpToLatest}>有新人工消息，跳到最新</button>}
    </>
  );
}

afterEach(cleanup);

it('浏览较早记录时，新人工消息保留阅读位置并提示跳转，回到底部后继续跟随', async () => {
  const { rerender } = render(<Transcript latest={1} />);
  const scroll = screen.getByRole('log');
  let scrollHeight = 800;
  Object.defineProperties(scroll, {
    clientHeight: { value: 300 },
    scrollHeight: { get: () => scrollHeight }
  });
  scroll.scrollTop = 100;
  fireEvent.scroll(scroll);

  scrollHeight = 850;
  rerender(<Transcript latest={2} />);
  expect(scroll.scrollTop).toBe(100);
  const jump = screen.getByRole('button', { name: '有新人工消息，跳到最新' });
  await userEvent.click(jump);
  expect(scroll.scrollTop).toBe(550);
  expect(jump).not.toBeInTheDocument();

  scrollHeight = 900;
  rerender(<Transcript latest={3} />);
  expect(scroll.scrollTop).toBe(600);
  expect(screen.queryByRole('button', { name: '有新人工消息，跳到最新' })).not.toBeInTheDocument();
});

it('仍在底部时打开旧工单，新人工消息保留展开位置', async () => {
  const { rerender } = render(<Transcript latest={1} />);
  const scroll = screen.getByRole('log');
  Object.defineProperties(scroll, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 900 }
  });
  await userEvent.click(screen.getByRole('button', { name: '查看较早记录' }));
  rerender(<Transcript latest={2} />);

  expect(scroll.scrollTop).toBe(0);
  expect(screen.getByRole('button', { name: '有新人工消息，跳到最新' })).toBeVisible();
});
