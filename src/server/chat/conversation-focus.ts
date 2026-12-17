import type { ChatFocus, ChatContextStore } from './context-store.js';
import type { ResolvedChatContext } from './request-context.js';
import type { IntentContextHint } from './handoff.js';
import { FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { productCatalog } from '../products/corpus.js';
import type { ProductCatalog } from '../products/catalog.js';
import type { ChatResponse } from '../../shared/chat.js';
import type { ProductAnswer } from '../products/answer.js';
import type { JointAnswer } from '../products/joint-answer.js';

/**
 * 咨询焦点的读写边界。
 *
 * 只声明焦点模块真正需要的依赖，不导入共用入口，避免业务判断与入口互相依赖。
 * `productCatalog` 为目录替身入口，缺省时按当前目录回读公开型号。
 */
export interface FocusDeps {
  chatContext?: ChatContextStore;
  productCatalog?: ProductCatalog;
}

/**
 * 分类提示：只带已核实的咨询类型与公开型号/政策主题。
 *
 * 型号从当前目录回读，不在会话里维护第二份映射；目录不可用时只带咨询类型。
 * 历史问句、候选列表、页句柄与上一轮答复都不进入提示。
 */
export function intentContextHintOf(
  focus: ChatFocus | undefined,
  deps: FocusDeps
): IntentContextHint | undefined {
  if (!focus) return undefined;
  if (focus.kind === 'policy') {
    return focus.policyTopic ? { kind: 'policy', policyTopic: focus.policyTopic } : undefined;
  }
  if (!focus.productId) return undefined;
  const catalog = deps.productCatalog ?? productCatalog();
  // 目录换版后旧焦点不能复用（解析器同样按指纹拒绝），提示也不能指向新目录的型号。
  if (focus.catalogFingerprint !== catalog.fingerprint) return undefined;
  const model = catalog.product(focus.productId)?.model;
  return { kind: focus.kind, ...(model ? { model } : {}) };
}

/**
 * 焦点提交：只在业务结果边界写入，并且必须带回读取时捕获的代次。
 *
 * 代次不符（同一页有更新的请求）、记录已过期或绑定变化时提交失败，
 * 迟到结果因此无法覆盖更新的焦点，也无法重建已清除的记录。
 */
export function commitChatFocus(
  deps: FocusDeps,
  context: ResolvedChatContext,
  focus: ChatFocus | undefined,
  now: number
): void {
  const snapshot = context.snapshot;
  if (!snapshot || !deps.chatContext) return;
  try {
    deps.chatContext.commit(snapshot, { ...(focus ? { focus } : {}), now });
  } catch {
    // 记忆不可用不阻断业务响应：本轮照常返回结果，下一轮自然按无记忆处理。
  }
}

/**
 * 进入查单、办理或人工交接时退出当前页的咨询焦点。
 *
 * 业务状态与提交权限只依据服务端会话与流程记录；咨询记忆不随办理延续。
 * 人工接管还要作废该访客其它页面的焦点，由调用方在建单成功后另行触发。
 */
export function exitChatFocus(
  deps: FocusDeps,
  context: ResolvedChatContext,
  now: number
): void {
  commitChatFocus(deps, context, undefined, now);
}

/** 人工建单后让该访客所有页面上已确认的商品或政策焦点失效。 */
export function invalidateVisitorFocus(deps: FocusDeps, visitorId: string): void {
  if (!deps.chatContext) return;
  try {
    deps.chatContext.invalidateVisitor(visitorId);
  } catch {
    // 记忆清理失败不影响业务交接：旧焦点最迟在 30 分钟内自然过期。
  }
}

/**
 * 独立政策答复的可沿用焦点。
 *
 * 成功答复一律换成政策焦点并清除 SKU；只有全部政策出处都能映射到唯一公开主题时
 * 才带 `policyTopic` 与语料版本，多主题或无法映射时不任选其一。
 * 证据不足与失败不提交，避免把没有结论的轮次当成一次有效咨询。
 */
export function policyFocusOf(
  response: ChatResponse,
  corpus: readonly FaqEntry[]
): { commit: boolean; focus?: ChatFocus } {
  if (response.status !== 'answered') return { commit: false };
  const topics = new Set<string>();
  let mappable = true;
  for (const source of response.sources ?? [response.source]) {
    // 商品出处不属于政策主题；联合问答的焦点由商品与政策两侧共同决定。
    if (source.kind === 'product') continue;
    const entry = corpus.find((candidate) => candidate.id === source.id);
    if (!entry) {
      mappable = false;
      continue;
    }
    topics.add(entry.topic);
  }
  const topic = mappable && topics.size === 1 ? [...topics][0] : undefined;
  return {
    commit: true,
    focus: {
      kind: 'policy',
      ...(topic ? { policyTopic: topic, corpusVersion: FAQ_CORPUS_VERSION } : {})
    }
  };
}

/**
 * 商品单问的可沿用焦点。
 *
 * 只有 answered 且唯一 SKU 才写入，指纹取自调用方使用的同一份目录实例，
 * 换版后旧指纹自然失效；歧义、未收录、资料不可用与澄清都不产生焦点，
 * 由提交边界清除旧焦点，避免下一轮跳回上一轮的旧款。
 */
export function productFocusOf(
  answer: ProductAnswer,
  catalog: ProductCatalog
): ChatFocus | undefined {
  return answer.response.status === 'answered' && answer.productId
    ? {
        kind: 'product',
        productId: answer.productId,
        catalogFingerprint: catalog.fingerprint
      }
    : undefined;
}

/**
 * 商品与政策联合问答的可沿用焦点。
 *
 * 只有 answered 且带出唯一 SKU 才写联合焦点；政策主题只在唯一公开主题时附带。
 * 其余结果不产生焦点，提交边界据此清除旧对象，避免下一轮跳回旧款。
 */
export function jointFocusOf(
  answer: JointAnswer,
  catalog: ProductCatalog
): ChatFocus | undefined {
  return answer.response.status === 'answered' && answer.productId
    ? {
        kind: 'joint',
        productId: answer.productId,
        catalogFingerprint: catalog.fingerprint,
        ...(answer.policyTopic
          ? { policyTopic: answer.policyTopic, corpusVersion: FAQ_CORPUS_VERSION }
          : {})
      }
    : undefined;
}
