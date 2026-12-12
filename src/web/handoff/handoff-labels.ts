import type { HandoffTicket } from '../../shared/handoff';

export const handoffStateLabels = {
  waiting: '待接单',
  in_progress: '处理中',
  closed: '已结束'
} satisfies Record<HandoffTicket['state'], string>;
