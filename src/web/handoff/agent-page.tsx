import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Tag } from 'antd';
import { handoffActionResponseSchema } from '../../shared/handoff';
import { readCurrentHandoff, submitHandoffAction } from './handoff-client';
import { handoffStateLabels } from './handoff-labels';

const flowStepLabels = new Map([
  ['reason', '选择原因'],
  ['declaration', '商品状态申报'],
  ['address', '填写新地址'],
  ['confirmation', '等待确认']
]);
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export function AgentPage() {
  const [current, setCurrent] = useState<Awaited<ReturnType<typeof readCurrentHandoff>> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [actionMessage, setActionMessage] = useState('');
  const [closingTicketId, setClosingTicketId] = useState<string | null>(null);
  const activeRead = useRef<AbortController | null>(null);
  const ticket = current?.kind === 'ready' ? current.ticket : null;

  const refreshTicket = useCallback(async () => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    try {
      const result = await readCurrentHandoff(controller.signal);
      if (controller.signal.aborted) return;
      setCurrent(result);
      setLoadFailed(false);
    } catch {
      if (!controller.signal.aborted) setLoadFailed(true);
    } finally {
      if (activeRead.current === controller) activeRead.current = null;
    }
  }, []);

  useEffect(() => {
    void refreshTicket();
    return () => activeRead.current?.abort();
  }, [refreshTicket]);

  async function actOnTicket(action: 'claim' | 'close') {
    if (!ticket || actionPending) return;
    // 作废动作发起前的读取，避免迟到的旧状态覆盖操作结果。
    activeRead.current?.abort();
    setActionPending(true);
    setActionMessage('');
    try {
      const response = await submitHandoffAction(ticket.ticketId, action);
      if (response.status === 409) {
        setActionMessage('工单状态已变化，请查看刷新后的状态。');
        await refreshTicket();
        return;
      }
      if (!response.ok) throw new Error('工单操作失败');
      const result = handoffActionResponseSchema.parse(await response.json());
      setCurrent({ kind: 'ready', ticket: result.ticket });
      setLoadFailed(false);
      setActionMessage(result.message);
    } catch {
      setActionMessage('操作暂时无法完成，请查看状态后重试。');
      await refreshTicket();
    } finally {
      setClosingTicketId(null);
      setActionPending(false);
    }
  }

  return (
    <main className="agent-page">
      <header className="agent-page__header">
        <div>
          <h1>模拟坐席</h1>
          <p>仅处理当前访客的演示工单。</p>
        </div>
        <div className="agent-page__actions">
          <Button href="/">返回顾客页</Button>
          <Button disabled={actionPending} onClick={() => { setActionMessage(''); void refreshTicket(); }}>刷新状态</Button>
        </div>
      </header>
      {loadFailed && <p role="alert">工单状态暂时无法读取。</p>}
      {!current && !loadFailed && <p role="status">正在读取工单…</p>}
      {current?.kind === 'session_required' && <p>请先在顾客页领取示例订单。</p>}
      {current?.kind === 'ready' && !current.ticket && <p>暂无工单，请在顾客页发起转人工。</p>}
      {ticket && (
        <section className="agent-ticket" aria-labelledby="agent-ticket-title">
          <h2 id="agent-ticket-title">工单详情</h2>
          <dl className="agent-ticket__details">
            <dt>工单编号</dt><dd className="mono">{ticket.ticketId}</dd>
            <dt>状态</dt><dd><Tag color={ticket.state === 'in_progress' ? 'success' : 'default'}>{handoffStateLabels[ticket.state]}</Tag></dd>
            {ticket.flowKind && <>
              <dt>原办理</dt>
              <dd>{ticket.flowKind === 'exchange' ? '换货' : '改地址'}{ticket.flowStep ? ` · ${flowStepLabels.get(ticket.flowStep) ?? '步骤待核对'}` : ''}</dd>
            </>}
            <dt>建单时间</dt><dd>{timeFormat.format(ticket.createdAt)}</dd>
            {ticket.claimedAt !== null && <><dt>接单时间</dt><dd>{timeFormat.format(ticket.claimedAt)}</dd></>}
            {ticket.closedAt !== null && <><dt>结束时间</dt><dd>{timeFormat.format(ticket.closedAt)}</dd></>}
            {ticket.closeReason && <>
              <dt>结束原因</dt>
              <dd>{ticket.closeReason === 'demo_completed' ? '模拟坐席完成' : '顾客撤回'}</dd>
            </>}
          </dl>
          {ticket.state === 'waiting' && <Button type="primary" loading={actionPending} onClick={() => void actOnTicket('claim')}>接单</Button>}
          {ticket.state === 'in_progress' && <Button onClick={() => setClosingTicketId(ticket.ticketId)}>结束交接</Button>}
        </section>
      )}
      {actionMessage && <p role="status">{actionMessage}</p>}
      <Modal
        title="结束这次交接？"
        open={ticket?.state === 'in_progress' && closingTicketId === ticket.ticketId}
        okText="确认结束"
        cancelText="取消"
        confirmLoading={actionPending}
        onOk={() => void actOnTicket('close')}
        onCancel={() => { if (!actionPending) setClosingTicketId(null); }}
      >
        <p>结束后工单只读，顾客可以返回助手。</p>
      </Modal>
    </main>
  );
}
