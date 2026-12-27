import { useRef, useState } from 'react';
import { Button, Modal, Tag } from 'antd';
import { handoffActionResponseSchema, type HandoffTicket } from '../../shared/handoff';
import { submitHandoffAction } from './handoff-client';
import { HandoffComposer } from './handoff-composer';
import { handoffStateLabels } from './handoff-labels';
import { HandoffTranscript } from './handoff-transcript';
import { useHandoffConversation } from './use-handoff-conversation';
import { useHandoffMessageScroll } from './use-handoff-message-scroll';

const flowKindLabels = {
  exchange: '换货',
  address: '改地址',
  return: '退货'
} satisfies Record<NonNullable<HandoffTicket['flowKind']>, string>;

const flowStepLabels = new Map([
  ['order', '选择订单'],
  ['reason', '选择原因'],
  ['declaration', '商品状态申报'],
  ['address', '填写新地址'],
  ['confirmation', '等待确认']
]);
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export function AgentPage() {
  const {
    ticket, messages, closeConfirmed, sessionRequired, loading, loadFailed, reconnecting, refresh, applyTicketAction, acceptMessage
  } = useHandoffConversation();
  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptScroll = useHandoffMessageScroll(transcriptRef, ticket?.ticketId, messages.at(-1)?.sequence);
  const [actionPending, setActionPending] = useState(false);
  const [actionMessage, setActionMessage] = useState<{ ticketId: string; kind: 'claimed' | 'error'; text: string } | null>(null);
  const [closingTicketId, setClosingTicketId] = useState<string | null>(null);
  const claimTicket = () => { actOnTicket('claim'); };

  async function actOnTicket(action: 'claim' | 'close') {
    if (!ticket || actionPending) return;
    const { ticketId } = ticket;
    setActionPending(true);
    setActionMessage(null);
    try {
      const response = await submitHandoffAction(ticketId, action);
      if (response.status === 409) {
        setActionMessage({ ticketId, kind: 'error', text: '工单状态已变化，请查看刷新后的状态。' });
        refresh();
        return;
      }
      if (!response.ok) throw new Error('工单操作失败');
      const result = handoffActionResponseSchema.parse(await response.json());
      applyTicketAction(result.ticket);
      if (action === 'claim') setActionMessage({ ticketId, kind: 'claimed', text: result.message });
    } catch {
      setActionMessage({ ticketId, kind: 'error', text: '操作暂时无法完成，请查看状态后重试。' });
      refresh();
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
          <Button disabled={actionPending} onClick={() => { setActionMessage(null); refresh(); }}>刷新状态</Button>
        </div>
      </header>
      {loadFailed && <p role="alert">工单状态暂时无法读取。</p>}
      {reconnecting && <p role="status">正在重新连接人工会话…</p>}
      {loading && <p role="status">正在读取工单…</p>}
      {sessionRequired && <p>请先在顾客页领取示例订单。</p>}
      {!ticket && !loading && !loadFailed && !sessionRequired && <p>暂无工单，请在顾客页发起转人工。</p>}
      {ticket && (
        <div className="agent-workspace">
          <section className="agent-ticket agent-workspace__ticket" aria-labelledby="agent-ticket-title">
            <h2 id="agent-ticket-title">工单详情</h2>
            <dl className="agent-ticket__details">
              <dt>工单编号</dt><dd className="mono">{ticket.ticketId}</dd>
              <dt>状态</dt><dd><Tag color={ticket.state === 'in_progress' ? 'success' : 'default'}>{handoffStateLabels[ticket.state]}</Tag></dd>
              {ticket.flowKind && (
              <>
                <dt>原办理</dt>
                <dd>{flowKindLabels[ticket.flowKind]}{ticket.flowStep ? ` · ${flowStepLabels.get(ticket.flowStep) ?? '步骤待核对'}` : ''}</dd>
              </>
            )}
              <dt>建单时间</dt><dd>{timeFormat.format(ticket.createdAt)}</dd>
              {ticket.claimedAt !== null && (
                <><dt>接单时间</dt><dd>{timeFormat.format(ticket.claimedAt)}</dd></>
              )}
              {ticket.closedAt !== null && (
                <><dt>结束时间</dt><dd>{timeFormat.format(ticket.closedAt)}</dd></>
              )}
              {ticket.closeReason && (
              <>
                <dt>结束原因</dt>
                <dd>{ticket.closeReason === 'demo_completed' ? '模拟坐席完成' : '顾客撤回'}</dd>
              </>
            )}
            </dl>
            {ticket.state === 'waiting' && (
            <Button type="primary" loading={actionPending} onClick={claimTicket}>接单</Button>
          )}
            {ticket.state === 'in_progress' && <Button onClick={() => setClosingTicketId(ticket.ticketId)}>结束交接</Button>}
          </section>
          <section className="agent-ticket agent-workspace__chat" aria-labelledby="agent-chat-title">
            <h2 id="agent-chat-title">人工对话</h2>
            {transcriptScroll.showNewMessages && <Button size="small" onClick={transcriptScroll.jumpToLatest}>跳到最新消息</Button>}
            <div className="handoff-transcript-scroll" ref={transcriptRef} onScroll={transcriptScroll.onScroll} role="log" aria-live="polite">
              <HandoffTranscript
                ticketId={ticket.ticketId}
                liveMessages={messages}
                onSessionExpired={refresh}
                onReadHistory={transcriptScroll.holdPosition}
              />
              {messages.length === 0 && <p>暂无人工消息。</p>}
              {closeConfirmed && (
              <p className="handoff-end-receipt">
                {ticket.closeReason === 'visitor_withdrew'
                  ? '顾客已撤回交接。'
                  : '模拟交接已结束，可以返回助手继续咨询。'}
              </p>
            )}
            </div>
            <HandoffComposer
              key={ticket.ticketId}
              sender="agent"
              ticketId={ticket.ticketId}
              state={ticket.state}
              onSent={acceptMessage}
              onTicketChanged={refresh}
            />
          </section>
        </div>
      )}
      {actionMessage && actionMessage.ticketId === ticket?.ticketId &&
        (actionMessage.kind === 'error' || ticket.state === 'in_progress') && <p role="status">{actionMessage.text}</p>}
      <Modal
        title="结束这次交接？"
        open={ticket?.state === 'in_progress' && closingTicketId === ticket.ticketId}
        okText="确认结束"
        cancelText="取消"
        confirmLoading={actionPending}
        onOk={() => { actOnTicket('close'); }}
        onCancel={() => { if (!actionPending) setClosingTicketId(null); }}
      >
        <p>结束后工单只读，顾客可以返回助手。</p>
      </Modal>
    </main>
  );
}
