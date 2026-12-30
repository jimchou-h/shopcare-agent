import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button } from 'antd';
import type { HandoffHistory as HandoffHistoryPage, HandoffTicket } from '../../shared/handoff';
import { readHandoffHistory } from './handoff-history-client';
import { HandoffTranscript } from './handoff-transcript';
import './handoff-history.css';

interface HandoffHistoryProps {
  currentTicketId: string;
  onSessionExpired?: () => void;
  onReadHistory?: () => void;
}

/** 在原对话中读取已结束工单。历史选择只切换这个只读区域。 */
export function HandoffHistory(props: HandoffHistoryProps) {
  return <HandoffHistoryPanel key={props.currentTicketId} {...props} />;
}

function HandoffHistoryPanel(props: HandoffHistoryProps) {
  const panelId = useId();
  const [open, setOpen] = useState(false);

  return (
    <div className="handoff-history">
      <Button size="small" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
        {open ? '收起历史工单' : '查看历史工单'}
      </Button>
      <div id={panelId} hidden={!open}>
        {open && <ClosedTicketHistory {...props} />}
      </div>
    </div>
  );
}

function ClosedTicketHistory({ currentTicketId, onSessionExpired, onReadHistory }: HandoffHistoryProps) {
  const [page, setPage] = useState<HandoffHistoryPage | null>(null);
  const [selected, setSelected] = useState<HandoffTicket | null>(null);
  const [expired, setExpired] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const requestRef = useRef<AbortController | null>(null);

  const sessionExpired = useCallback(() => {
    requestRef.current?.abort();
    setPage(null);
    setSelected(null);
    setExpired(true);
    onSessionExpired?.();
  }, [onSessionExpired]);

  const fetchPage = useCallback((before?: string) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    readHandoffHistory(controller.signal, before).then((result) => {
      if (controller.signal.aborted) return;
      if (result.kind === 'session_required') {
        sessionExpired();
        return;
      }
      setPage((previous) => (before === undefined || !previous ? result.page : {
        tickets: [...previous.tickets, ...result.page.tickets],
        nextCursor: result.page.nextCursor
      }));
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
  }, [sessionExpired]);

  function load(before?: string) {
    setLoading(true);
    setFailed(false);
    fetchPage(before);
  }

  const [initialSessionHandler, setInitialSessionHandler] = useState(() => onSessionExpired);
  if (initialSessionHandler !== onSessionExpired) {
    setInitialSessionHandler(() => onSessionExpired);
    setLoading(true);
    setFailed(false);
  }
  useEffect(() => {
    fetchPage();
    return () => requestRef.current?.abort();
  }, [fetchPage]);

  if (expired) return <p role="status">演示会话已失效。</p>;
  if (!page) { return failed ? (
    <div role="alert">暂时无法读取工单历史。 <Button size="small" onClick={() => { load(); }}>重试</Button></div>
  ) : <p role="status">正在读取工单历史…</p>; }

  const visibleTickets = page.tickets.filter((ticket) => ticket.ticketId !== currentTicketId);
  const next = page.nextCursor;
  return (
    <>
      {visibleTickets.length > 0 ? (
        <ul className="handoff-history__tickets" aria-label="已结束工单">
          {visibleTickets.map((ticket) => (
            <li key={ticket.ticketId}>
              <Button
                size="small"
                aria-pressed={selected?.ticketId === ticket.ticketId}
                onClick={() => {
                onReadHistory?.();
                setSelected(ticket);
              }}
              >
                查看工单 {ticket.ticketId}
              </Button>
            </li>
          ))}
        </ul>
      ) : next === null && <p>暂无其他已结束工单。</p>}
      {next !== null && (
        <Button
          size="small"
          loading={loading}
          onClick={() => {
          onReadHistory?.();
          load(next);
        }}
        >更早的工单
        </Button>
      )}
      {failed && <p role="alert">暂时无法读取更早的工单，请重试。</p>}
      {selected && (
        <section className="handoff-history__transcript" aria-label={`工单 ${selected.ticketId} 的只读记录`}>
          <HandoffTranscript ticketId={selected.ticketId} onSessionExpired={sessionExpired} onReadHistory={onReadHistory} />
          <p>{selected.closeReason === 'visitor_withdrew' ? '顾客撤回' : '模拟坐席完成'}</p>
        </section>
      )}
    </>
  );
}
