import type { ComponentProps, ReactNode } from 'react';
import { ChatIcon } from '../chat/chat-icon';

type CardProps = ComponentProps<'section'> & {
  icon: ComponentProps<typeof ChatIcon>['name'];
  title: string;
  extra?: ReactNode;
};

/** 只统一业务卡片的视觉层次，办理步骤和可操作状态仍由各自流程决定。 */
export function CommerceCard({ icon, title, extra, children, className = '', ...props }: CardProps) {
  return (
    <section className={`commerce-card ${className}`} aria-label={title} {...props}>
      <header className="commerce-card__header">
        <ChatIcon name={icon} size={16} />
        {title}
        {extra && <span className="commerce-card__extra">{extra}</span>}
      </header>
      <div className="commerce-card__body">{children}</div>
    </section>
  );
}

export function ApplicationCard({ kind, applicationId, children }: {
  kind: 'exchange' | 'return';
  applicationId: string;
  children: ReactNode;
}) {
  return (
    <CommerceCard
      icon="check"
      className="application-card"
      title={kind === 'exchange' ? '换货申请已提交' : '退货申请已提交'}
      data-testid={`${kind}-receipt`}
      role="status"
    >
      <div className="application-card__id">
        申请编号
        <strong className="mono" data-testid={`${kind}-application-id`}>{applicationId}</strong>
      </div>
      {children}
    </CommerceCard>
  );
}
