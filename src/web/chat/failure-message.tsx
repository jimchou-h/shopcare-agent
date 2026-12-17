import { Alert, Button, Flex, Typography } from 'antd';

/** 失败消息：展示未完成的问题与错误文案，提供只重试这一轮的入口。 */
export function FailureMessage({
  message,
  onRetry,
  retryable = true
}: {
  message: { question: string; message: string; partialAnswer?: string; fieldError?: boolean };
  onRetry: () => void;
  /** 已知字段校验失败时关闭重放入口，改由原卡片就地修正。 */
  retryable?: boolean;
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
          {retryable && (
            <div>
              <Button size="small" onClick={onRetry}>
                重试
              </Button>
            </div>
          )}
        </Flex>
      }
    />
  );
}
