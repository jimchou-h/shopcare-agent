import { Alert, Button, Flex, Typography } from 'antd';

/** 失败消息：展示未完成的问题与错误文案，提供只重试这一轮的入口。 */
export function FailureMessage({
  message,
  onRetry,
  retryable = true,
  retryDisabled = false,
  stale = false
}: {
  message: {
    id: number;
    question: string;
    message: string;
    partialAnswer?: string;
    fieldError?: boolean;
    knownInvalid?: boolean;
  };
  /** 把消息 id 交回 useChat，只重试顾客点击的那一轮。 */
  onRetry: (id: number) => void;
  /** 已知失效时关闭重放入口，改由当前卡就地修正或重新核对。 */
  retryable?: boolean;
  /** 聊天或确认在途时暂时锁定原请求重试，不改变结果未知时的重试权限。 */
  retryDisabled?: boolean;
  /** 动作指向的换货卡已被替代、取消或完成：本轮重试永久失效，不允许重放旧说明。 */
  stale?: boolean;
}) {
  return (
    <Alert
      className="notice-card notice-card--error"
      type="error"
      showIcon
      data-testid="request-failed"
      title="未完成的问题"
      description={
        <Flex vertical gap={6}>
          <Typography.Text strong data-testid="failed-question">
            {message.question}
          </Typography.Text>
          {message.partialAnswer && <p>{message.partialAnswer}</p>}
          <span data-testid="failure-message">{message.message}</span>
          {message.fieldError && <span data-testid="failure-field-hint">请在原卡片修改后重新提交。</span>}
          {message.knownInvalid && <span data-testid="failure-known-invalid-hint">该操作已失效，请查看当前办理。</span>}
          {stale && <span data-testid="failure-stale-hint">该卡片对应的办理已结束，请查看当前卡片。</span>}
          {retryable && (
            <div>
              <Button size="small" disabled={retryDisabled} onClick={() => onRetry(message.id)}>
                重试
              </Button>
            </div>
          )}
        </Flex>
      }
    />
  );
}
