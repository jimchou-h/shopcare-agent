import { createHash, randomBytes } from 'node:crypto';
import type { AfterSalesOperation, PurchaseTarget } from '../../shared/purchases.js';
import type { SwitchSnapshot } from '../flows/after-sales-switch.js';

/**
 * 单实例、服务端有界内存的咨询上下文存储。
 *
 * 为什么不落库：本票只服务同页短期追问，重启即为空是可接受且更安全的边界；
 * 引入持久化表会顺带引入保留期、清理任务与跨副本一致性问题，超出演示范围。
 * 为什么不信任客户端历史：回传历史既无法验证归属，也可能夹带订单与个人信息。
 */

/** 距离创建或最后一次有效咨询满 30 分钟失效；读取只校验，不续期。 */
export const CHAT_CONTEXT_TTL_MS = 30 * 60 * 1000;

/** 每实例最多保留的页条目；空记录同样受限，避免刷句柄打满内存。 */
export const CHAT_CONTEXT_MAX_ENTRIES = 2000;

/** 已核实的咨询类型；`joint` 与 `policy` 留给后续联合问答与政策焦点。 */
export type ChatFocusKind = 'product' | 'joint' | 'policy';

/**
 * 一条可自动沿用的咨询焦点。
 *
 * 只保存服务端可核验的公开身份：SKU 与目录指纹、或公开政策主题及已核验条款 ID。
 * 不保存问句、答复、顾客条件、订单号、手机号等自由文本，也不保存任何资格结论。
 */
export interface ChatFocus {
  kind: ChatFocusKind;
  productId?: string;
  catalogFingerprint?: string;
  policyTopic?: string;
  corpusVersion?: string;
  /**
   * 上轮最终政策出处去重后唯一、且在维度映射中登记的公开条款 ID。
   * 仅用于下一轮判断省略追问的维度，不由客户端自填或从候选第一名推导。
   */
  verifiedPolicyId?: string;
  /** 语料版本与映射指纹的组合身份；语料或映射换版后旧条款 ID 不再可用。 */
  policyAspectVersion?: string;
}

/** 读取时核验过的归属摘要；只在服务端内部回传，不外发给页面、模型或轨迹。 */
export interface ChatContextBinding {
  cookieDigest: string;
  visitorId?: string;
}

/** 读取结果：调用方拿到的代次必须原样带回提交，迟到结果因此无法覆盖更新的焦点。 */
export interface ChatContextSnapshot {
  contextId: string;
  sequence: number;
  binding: ChatContextBinding;
  focus?: ChatFocus;
}

export interface IssueChatContextInput {
  cookieDigest: string;
  visitorId?: string;
  now: number;
}

export interface ReadChatContextInput {
  contextId: string;
  /** 浏览器 Cookie 令牌摘要；缺失即无法核验归属。 */
  cookieDigest?: string;
  visitorId?: string;
  now: number;
  /** 购买卡只核对已提交代次，不能让正在进行的咨询丢失提交资格。 */
  readOnly?: boolean;
}

interface PurchaseChoice {
  interactionId: string;
  targets: readonly PurchaseTarget[];
  switchSnapshot?: SwitchSnapshot;
  operation?: AfterSalesOperation;
}

/** 每页至多保留一次购买查询及其最新候选，或一次 MCP 查单的明细选择。 */
export type ChatPurchaseState = { sessionDigest: string; switchSnapshot?: SwitchSnapshot } & (
  | {
      lookup: { actionId: string; skuId: string; catalogFingerprint: string };
      choice?: PurchaseChoice;
    }
  | { lookup?: undefined; choice: PurchaseChoice }
);

export interface InvalidateChatContextInput {
  contextId: string;
  /** 浏览器 Cookie 令牌摘要；缺失即无法核验归属，不做任何删除。 */
  cookieDigest?: string;
  visitorId?: string;
  now: number;
}

export interface ChatContextStore {
  issue: (input: IssueChatContextInput) => { contextId: string; expiresAt: number };
  read: (input: ReadChatContextInput) => ChatContextSnapshot | undefined;
  /** 省略 focus 表示清除可沿用的焦点；代次或归属不符时不写入。 */
  commit: (snapshot: ChatContextSnapshot, change: { focus?: ChatFocus; now: number }) => boolean;
  /** 购买动作只在签发它的页和代次有效；读写都不会续期。 */
  readPurchase: (snapshot: ChatContextSnapshot, now: number) => ChatPurchaseState | undefined;
  writePurchase: (snapshot: ChatContextSnapshot, value: ChatPurchaseState, now: number) => boolean;
  /**
   * 仅失效本轮维度锚点：保留焦点其余字段（含仍有效的商品绑定），不写新焦点、不续期。
   *
   * 与 commit 共用过期、归属和代次校验：迟到结果不能清除更新的维度，也不能重建记录。
   * 已发布澄清/证据不足走这里；取消、护栏、限流和未发布失败不调用任何提交方式。
   */
  invalidateAspect: (snapshot: ChatContextSnapshot, now: number) => boolean;
  /**
   * 按当前归属作废页句柄，供顾客主动清除。
   *
   * 只在句柄、浏览器 Cookie 与访客绑定全部匹配时删除：不存在、已过期或归属不符
   * 都返回 false 且不改动任何记录，因此重复清除与跨访客尝试都不会误删。
   * 删除后迟到的请求提交失败，旧结果无法重建已清除的焦点。
   */
  invalidate: (input: InvalidateChatContextInput) => boolean;
  /**
   * 使某个访客的全部页焦点失效，供人工工单创建时切断旧咨询。
   *
   * 坐席消息与顾客在人工接待中的原文都不建立 AI 焦点；建单时把该访客已确认的
   * 商品与政策主题一并作废，结单后只能重新提问建立新焦点。匿名记录不受影响，
   * 返回实际删除的条目数（只用于测试与诊断）。
   */
  invalidateVisitor: (visitorId: string) => number;
  /** 当前条目数；只用于测试与容量断言。 */
  size: () => number;
}

/** 页句柄与 Cookie 令牌都只以摘要形式进入内存；原始令牌不落任何服务端存储。 */
export function hashContextToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 32 字节随机令牌；页句柄与浏览器 Cookie 各生成一次，互不派生。 */
export function createContextToken(): string {
  return randomBytes(32).toString('base64url');
}

interface ChatContextEntry {
  /** 页句柄摘要：与 Map 键同一值，显式保存便于核对记录字段。 */
  handleDigest: string;
  cookieDigest: string;
  visitorId?: string;
  /** 服务端接收顺序代次：每次读取分配一次，提交按代次比对。 */
  sequence: number;
  lastAccessedAt: number;
  expiresAt: number;
  focus?: ChatFocus;
  purchase?: { sequence: number; state: ChatPurchaseState };
}

export interface ChatContextStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
}

const anonymous = (visitorId: string | undefined): string | null => visitorId ?? null;

/**
 * 创建进程内上下文存储。
 *
 * 归属校验同时要求「页句柄摘要匹配」和「浏览器 Cookie 摘要匹配」：
 * 句柄在页面内存里，Cookie 只在 HttpOnly 域内，两者同时对上才说明是同一浏览器
 * 的同一页。句柄被复制到别的浏览器时缺少 Cookie 摘要，读不到任何焦点。
 */
export function createChatContextStore(
  options: ChatContextStoreOptions = {}
): ChatContextStore {
  const ttlMs = options.ttlMs ?? CHAT_CONTEXT_TTL_MS;
  const maxEntries = options.maxEntries ?? CHAT_CONTEXT_MAX_ENTRIES;
  // Map 的插入顺序就是 LRU 顺序：每次有效访问把条目移到末尾，淘汰时删除最前面的键。
  const entries = new Map<string, ChatContextEntry>();

  /** 读取先回收过期条目；回收只影响内存占用，不改变业务结论。 */
  function evictExpired(now: number): void {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  }

  function evictOverflow(): void {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) return;
      entries.delete(oldest.value);
    }
  }

  function touch(key: string, entry: ChatContextEntry): void {
    entries.delete(key);
    entries.set(key, entry);
  }

  /** 统一归属校验：过期、Cookie 摘要不符或访客绑定不符都不返回条目。 */
  function lookup(input: ReadChatContextInput): { key: string; entry: ChatContextEntry } | undefined {
    const key = hashContextToken(input.contextId);
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= input.now) {
      entries.delete(key);
      return undefined;
    }
    // 没有 Cookie 令牌或摘要不一致时一律视为不可用，不回退到「只凭句柄」。
    if (!input.cookieDigest || entry.cookieDigest !== input.cookieDigest) return undefined;
    // 匿名记录只接受匿名请求；绑定过访客的记录必须仍是同一访客。
    if (anonymous(entry.visitorId) !== anonymous(input.visitorId)) return undefined;
    return { key, entry };
  }

  function atCurrentSequence(snapshot: ChatContextSnapshot, now: number) {
    const found = lookup({ contextId: snapshot.contextId, ...snapshot.binding, now });
    return found?.entry.sequence === snapshot.sequence ? found : undefined;
  }

  return {
    issue(input) {
      evictExpired(input.now);
      const contextId = createContextToken();
      const handleDigest = hashContextToken(contextId);
      const entry: ChatContextEntry = {
        handleDigest,
        cookieDigest: input.cookieDigest,
        ...(input.visitorId ? { visitorId: input.visitorId } : {}),
        sequence: 0,
        lastAccessedAt: input.now,
        expiresAt: input.now + ttlMs
      };
      entries.set(handleDigest, entry);
      evictOverflow();
      return { contextId, expiresAt: entry.expiresAt };
    },

    read(input) {
      const found = lookup(input);
      if (!found) return undefined;
      const { key, entry } = found;
      // 读取分配新的代次，让更早开始的请求无法在完成时覆盖更新的焦点。
      if (!input.readOnly) {
        entry.sequence += 1;
        entry.lastAccessedAt = input.now;
        touch(key, entry);
      }
      return {
        contextId: input.contextId,
        sequence: entry.sequence,
        binding: {
          cookieDigest: entry.cookieDigest,
          ...(entry.visitorId ? { visitorId: entry.visitorId } : {})
        },
        ...(entry.focus ? { focus: { ...entry.focus } } : {})
      };
    },

    commit(snapshot, change) {
      const found = atCurrentSequence(snapshot, change.now);
      if (!found) return false;
      const { key, entry } = found;

      // 只有真正提交了可沿用的焦点才算「一次有效咨询」并延长有效期；
      // 澄清、拦截、失败与取消都不续期，避免失败轮无限期保留旧状态。
      if (change.focus) {
        entry.focus = { ...change.focus };
        entry.expiresAt = change.now + ttlMs;
      } else {
        delete entry.focus;
      }
      delete entry.purchase;
      entry.lastAccessedAt = change.now;
      touch(key, entry);
      evictOverflow();
      return true;
    },

    readPurchase(snapshot, now) {
      const purchase = atCurrentSequence(snapshot, now)?.entry.purchase;
      return purchase?.sequence === snapshot.sequence ? purchase.state : undefined;
    },

    writePurchase(snapshot, state, now) {
      const found = atCurrentSequence(snapshot, now);
      if (!found) return false;
      found.entry.purchase = { sequence: snapshot.sequence, state };
      return true;
    },

    invalidateAspect(snapshot, now) {
      const entry = atCurrentSequence(snapshot, now)?.entry;
      if (!entry) return false;
      if (!entry.focus) return true;
      // corpusVersion 还用于校验 policyTopic，不能顺带删除；只移除维度身份字段。
      const focus = { ...entry.focus };
      delete focus.verifiedPolicyId;
      delete focus.policyAspectVersion;
      entry.focus = focus;
      return true;
    },

    invalidate(input) {
      const found = lookup(input);
      if (!found) return false;
      // 只删这一条记录：业务会话、订单、草稿、消息与工单都不在这里，清除不会波及。
      entries.delete(found.key);
      return true;
    },

    invalidateVisitor(visitorId) {
      // 人工接管意味着业务上下文转入坐席侧：该访客所有页面上已确认的商品焦点都失效，
      // 避免结单后旧型号被自动带回；订单、工单与消息不在此存储中，一律不动。
      let removed = 0;
      for (const [key, entry] of entries) {
        if (anonymous(entry.visitorId) !== visitorId) continue;
        entries.delete(key);
        removed += 1;
      }
      return removed;
    },

    size() {
      return entries.size;
    }
  };
}
