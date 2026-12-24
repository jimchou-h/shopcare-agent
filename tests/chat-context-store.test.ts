import { describe, expect, it } from 'vitest';
import { FAQ_CORPUS_VERSION } from '../src/server/faq/corpus.js';
import { loadPolicyAspects } from '../src/server/policy/policy-aspects.js';
import {
  CHAT_CONTEXT_TTL_MS,
  createChatContextStore,
  hashContextToken,
  type ChatContextStore,
  type ChatFocus
} from '../src/server/chat/context-store';

const T0 = Date.UTC(2026, 11, 15, 9, 0, 0);
const COOKIE = hashContextToken('cookie-a');
const OTHER_COOKIE = hashContextToken('cookie-b');
const FOCUS: ChatFocus = { kind: 'product', productId: 'l1', catalogFingerprint: 'fp-1' };

interface Seeded {
  contextId: string;
  /** 建立焦点后仍是最新代次的快照；需要提交时直接复用它。 */
  snapshot: ReturnType<ChatContextStore['read']>;
}

/** 签发并在给定时刻建立商品焦点；`snapshot` 是建立焦点那次读取的代次。 */
function seed(
  store: ChatContextStore,
  options: { now?: number; cookieDigest?: string; visitorId?: string } = {}
): Seeded {
  const now = options.now ?? T0;
  const cookieDigest = options.cookieDigest ?? COOKIE;
  const issued = store.issue({ cookieDigest, ...(options.visitorId ? { visitorId: options.visitorId } : {}), now });
  const snapshot = store.read({
    contextId: issued.contextId,
    cookieDigest,
    ...(options.visitorId ? { visitorId: options.visitorId } : {}),
    now
  });
  expect(snapshot).toBeDefined();
  store.commit(snapshot!, { focus: FOCUS, now });
  // 提交会占用代次；后续回读拿到的是更新后的代次。
  const latest = store.read({
    contextId: issued.contextId,
    cookieDigest,
    ...(options.visitorId ? { visitorId: options.visitorId } : {}),
    now
  });
  return { contextId: issued.contextId, snapshot: latest };
}

describe('咨询上下文存储：有效期边界', () => {
  it('29 分 59 秒仍可沿用焦点，30 分钟整失效；读取本身不续期', () => {
    const store = createChatContextStore();
    const seeded = seed(store);

    const justBefore = store.read({
      contextId: seeded.contextId,
      cookieDigest: COOKIE,
      now: T0 + CHAT_CONTEXT_TTL_MS - 1000
    });
    expect(justBefore?.focus).toEqual(FOCUS);

    // 上一条读取没有延长有效期：到点后立刻失效。
    const atDeadline = store.read({
      contextId: seeded.contextId,
      cookieDigest: COOKIE,
      now: T0 + CHAT_CONTEXT_TTL_MS
    });
    expect(atDeadline).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  it('提交新焦点会续期，清除焦点不延长有效期', () => {
    const renewed = createChatContextStore();
    const seeded = seed(renewed);
    const halfway = T0 + CHAT_CONTEXT_TTL_MS - 60_000;

    expect(renewed.commit(seeded.snapshot!, { focus: FOCUS, now: halfway })).toBe(true);
    // 续期后到原到期时间仍有效。
    expect(
      renewed.read({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 + CHAT_CONTEXT_TTL_MS })
        ?.focus
    ).toEqual(FOCUS);
    expect(
      renewed.read({
        contextId: seeded.contextId,
        cookieDigest: COOKIE,
        now: halfway + CHAT_CONTEXT_TTL_MS
      })
    ).toBeUndefined();

    // 清除焦点（省略 focus）不续期：仍在原到期时间失效。
    const cleared = createChatContextStore();
    const other = seed(cleared);
    const nearEnd = T0 + CHAT_CONTEXT_TTL_MS - 1000;
    const clearing = cleared.read({ contextId: other.contextId, cookieDigest: COOKIE, now: nearEnd });
    expect(clearing?.focus).toEqual(FOCUS);
    expect(cleared.commit(clearing!, { now: nearEnd })).toBe(true);
    expect(
      cleared.read({ contextId: other.contextId, cookieDigest: COOKIE, now: nearEnd })?.focus
    ).toBeUndefined();
    expect(
      cleared.read({ contextId: other.contextId, cookieDigest: COOKIE, now: T0 + CHAT_CONTEXT_TTL_MS })
    ).toBeUndefined();
  });
});

describe('咨询上下文存储：代次与清除', () => {
  it('迟到的旧请求不能覆盖更新的焦点', () => {
    const store = createChatContextStore();
    const issued = store.issue({ cookieDigest: COOKIE, now: T0 });
    // 两个请求先后读取，后读到的代次更大。
    const earlier = store.read({ contextId: issued.contextId, cookieDigest: COOKIE, now: T0 });
    const later = store.read({ contextId: issued.contextId, cookieDigest: COOKIE, now: T0 + 1000 });

    expect(later!.sequence).toBeGreaterThan(earlier!.sequence);
    expect(
      store.commit(later!, {
        focus: { kind: 'product', productId: 'l1-pro', catalogFingerprint: 'fp-1' },
        now: T0 + 1000
      })
    ).toBe(true);
    // 旧请求晚到：代次不符，既不覆盖也不续期。
    expect(store.commit(earlier!, { focus: FOCUS, now: T0 + 2000 })).toBe(false);
    expect(store.read({ contextId: issued.contextId, cookieDigest: COOKIE, now: T0 + 2000 })?.focus)
      .toEqual({ kind: 'product', productId: 'l1-pro', catalogFingerprint: 'fp-1' });
  });

  it('清除只作废当前句柄，迟到结果无法重建；重复清除幂等', () => {
    const store = createChatContextStore();
    const seeded = seed(store);

    expect(store.invalidate({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 })).toBe(true);
    expect(store.read({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 })).toBeUndefined();
    expect(store.commit(seeded.snapshot!, { focus: FOCUS, now: T0 })).toBe(false);
    expect(store.read({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 })).toBeUndefined();
    expect(store.invalidate({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 })).toBe(false);
  });

  it('Cookie 摘要或访客绑定不符时不能清除别人的焦点', () => {
    const store = createChatContextStore();
    const seeded = seed(store, { visitorId: 'visitor-a' });

    expect(store.invalidate({ contextId: seeded.contextId, cookieDigest: OTHER_COOKIE, now: T0 })).toBe(false);
    expect(store.invalidate({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 })).toBe(false);
    expect(
      store.invalidate({
        contextId: seeded.contextId,
        cookieDigest: COOKIE,
        visitorId: 'visitor-b',
        now: T0
      })
    ).toBe(false);
    // 归属核对不过的清除请求不改动原记录。
    expect(
      store.read({ contextId: seeded.contextId, cookieDigest: COOKIE, visitorId: 'visitor-a', now: T0 })
        ?.focus
    ).toEqual(FOCUS);
  });

  it('过期句柄无法清除他人记录，也不会被误认为有效', () => {
    const store = createChatContextStore({ ttlMs: 1000 });
    const seeded = seed(store);
    const afterExpiry = T0 + 2000;
    expect(store.invalidate({ contextId: seeded.contextId, cookieDigest: COOKIE, now: afterExpiry })).toBe(false);
    expect(store.read({ contextId: seeded.contextId, cookieDigest: COOKIE, now: afterExpiry })).toBeUndefined();
  });
});

describe('咨询上下文存储：容量边界', () => {
  it('超过上限按最久未用淘汰，空记录同样受限', () => {
    const store = createChatContextStore({ maxEntries: 2 });
    const first = store.issue({ cookieDigest: COOKIE, now: T0 });
    const second = store.issue({ cookieDigest: COOKIE, now: T0 });
    expect(store.size()).toBe(2);

    // 访问 first 把它移到 LRU 末尾，随后第二条成为最久未用。
    expect(store.read({ contextId: first.contextId, cookieDigest: COOKIE, now: T0 })).toBeDefined();
    const third = store.issue({ cookieDigest: COOKIE, now: T0 });
    expect(store.size()).toBe(2);
    expect(store.read({ contextId: second.contextId, cookieDigest: COOKIE, now: T0 })).toBeUndefined();
    expect(store.read({ contextId: first.contextId, cookieDigest: COOKIE, now: T0 })).toBeDefined();
    expect(store.read({ contextId: third.contextId, cookieDigest: COOKIE, now: T0 })).toBeDefined();
  });
});

/** 仅由服务端按已核验出处写入的维度锚点；不携带自由文本或顾客事实。 */
const POLICY_FOCUS: ChatFocus = {
  kind: 'policy',
  policyTopic: '退货',
  corpusVersion: '2026-12-02.1',
  verifiedPolicyId: 'faq-return-shipping',
  policyAspectVersion: 'policy-aspects.v1@4228ae4ca5c7cdc7'
};

describe('咨询上下文存储：政策维度锚点归属与失效', () => {
  it('本人同页可沿用已核验条款，另一页、另一访客与伪造句柄不可读写或探测', () => {
    const store = createChatContextStore();
    const seeded = seed(store);
    expect(
      store.commit(seeded.snapshot!, { focus: POLICY_FOCUS, now: T0 })
    ).toBe(true);

    const samePage = store.read({
      contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 + 1000
    });
    expect(samePage?.focus).toEqual(POLICY_FOCUS);

    const anotherPage = store.issue({ cookieDigest: COOKIE, now: T0 + 1000 });
    expect(store.read({ contextId: anotherPage.contextId, cookieDigest: COOKIE, now: T0 + 1000 })?.focus)
      .toBeUndefined();
    // 复制句柄但缺少 Cookie 摘要或换成另一访客，均读不到任何字段。
    expect(store.read({ contextId: seeded.contextId, cookieDigest: OTHER_COOKIE, now: T0 + 1000 }))
      .toBeUndefined();
    expect(store.read({ contextId: seeded.contextId, now: T0 + 1000 })).toBeUndefined();
    expect(store.read({
      contextId: seeded.contextId, cookieDigest: COOKIE, visitorId: 'visitor-b', now: T0 + 1000
    })).toBeUndefined();
    expect(store.commit(seeded.snapshot!, {
      focus: { ...POLICY_FOCUS, verifiedPolicyId: 'faq-return-window' }, now: T0 + 1000
    })).toBe(false);
    expect(store.read({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 + 1000 })?.focus)
      .toEqual(POLICY_FOCUS);
    expect(store.invalidate({
      contextId: seeded.contextId, cookieDigest: OTHER_COOKIE, now: T0 + 1000
    })).toBe(false);
  });

  it('清除后迟到提交不重建维度；30 分钟到期与容量淘汰均使旧条款不可用', () => {
    const store = createChatContextStore();
    const seeded = seed(store);
    expect(store.commit(seeded.snapshot!, { focus: POLICY_FOCUS, now: T0 })).toBe(true);
    expect(store.invalidate({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 + 1000 })).toBe(true);
    expect(store.commit(seeded.snapshot!, { focus: POLICY_FOCUS, now: T0 + 2000 })).toBe(false);
    expect(store.read({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 + 2000 }))
      .toBeUndefined();

    const expiring = createChatContextStore();
    const old = seed(expiring);
    expect(expiring.commit(old.snapshot!, { focus: POLICY_FOCUS, now: T0 })).toBe(true);
    expect(expiring.read({
      contextId: old.contextId, cookieDigest: COOKIE, now: T0 + CHAT_CONTEXT_TTL_MS
    })).toBeUndefined();

    const bounded = createChatContextStore({ maxEntries: 1 });
    const evicted = seed(bounded);
    expect(bounded.commit(evicted.snapshot!, { focus: POLICY_FOCUS, now: T0 })).toBe(true);
    bounded.issue({ cookieDigest: COOKIE, now: T0 + 1000 });
    expect(bounded.read({ contextId: evicted.contextId, cookieDigest: COOKIE, now: T0 + 1000 }))
      .toBeUndefined();
  });

  it('语料或映射换版后旧锚点身份不符，读取方按无维度处理', () => {
    const store = createChatContextStore();
    const seeded = seed(store);
    expect(store.commit(seeded.snapshot!, { focus: POLICY_FOCUS, now: T0 })).toBe(true);
    const focus = store.read({ contextId: seeded.contextId, cookieDigest: COOKIE, now: T0 + 1000 })?.focus;
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    if (!aspects.ok || !focus) return;

    const usable = (candidate: ChatFocus | undefined) =>
      candidate?.corpusVersion === FAQ_CORPUS_VERSION &&
      candidate?.policyAspectVersion === aspects.map.identity;
    expect(usable(focus)).toBe(true);
    expect(usable({ ...focus, corpusVersion: '2027-01-01.1' })).toBe(false);
    expect(usable({ ...focus, policyAspectVersion: 'policy-aspects.v2@another-fp' })).toBe(false);
  });
});
