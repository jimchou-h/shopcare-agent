import type { OrderToolOrder } from '../../shared/order-tool.js';
import { orderToolOrderSchema } from '../../shared/order-tool.js';
import type { DemoRepository } from '../demo-session/repository.js';
import type { OrderToolClient } from './client.js';

/**
 * 本地开发/测试替身：未部署工具进程时保持查单可用。
 *
 * 生产入口要求显式配置 MCP 端点，因此线上查单不会走这里；真实协议路径由
 * 独立的端到端测试覆盖。替身仍复用同一份双键查询与对外 schema。
 */
export function createLocalOrderToolClient(repository: DemoRepository): OrderToolClient {
  return {
    async getStatus({ orderId, visitorId }) {
      const order = repository.findOrder(visitorId, orderId);
      if (!order) {
        return { status: 'not_found' };
      }
      const mapped: OrderToolOrder = orderToolOrderSchema.parse({
        orderId: order.orderId,
        productName: order.productName,
        status: order.status
      });
      return { status: 'ok', order: mapped };
    },
    async close() {
      // 没有外部连接需要释放。
    }
  };
}
