import {
  ChatUpstreamError,
  collectGenerationCandidates,
  type AnswerChatDeps
} from '../policy/answer-question.js';
import { CANDIDATE_BUDGET } from '../chat/candidate-evidence.js';
import { FAQ_CORPUS, type FaqEntry } from '../faq/corpus.js';
import { DeepSeekError, type DeepSeekGeneration } from '../deepseek/client.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { isSafeOutboundText, sanitizeOutboundText } from '../guardrails/output-protection.js';
import {
  toEvidenceUnit,
  validateEvidenceGeneration,
  type EvidenceUnit,
  type GenerationProblem
} from '../policy/validate-generation.js';
import type { ChatResponse } from '../../shared/chat.js';
import type { ContextualQueryContext } from '../policy/contextual-query-rewrite.js';
import type { FaqSource } from '../../shared/faq.js';
import type { ProductCatalog, ProductSection } from './catalog.js';
import {
  resolveProductTarget,
  type ProductFocus,
  type ProductMemoryDecision
} from './target.js';
import { vectorTraceAttributes } from '../faq/policy-vectors/online.js';

/** 规格和配件单独占两片。政策精排成功后取前三条。 */
const PRODUCT_UNIT_LIMIT = 2;
const RERANKED_POLICY_LIMIT = 3;

/**
 * 缺证限制说明的三种固定表述，只描述「本轮没有可核验的政策结论」这一事实。
 *
 * 不写具体事项、不推断政策是否覆盖该情形，也不使用「该部件」这类依赖问法的指代：
 * 联合问里的费用、期限等事项与部件无关，服务端也不按问句文本判断缺的是哪一项。
 */
const NO_POLICY_BASIS = '关于政策条件，现有政策依据不足，暂无法给出结论。';
const NO_VERIFIED_CONCLUSION = '关于政策条件，本轮未给出可核验的政策结论，暂无法给出结论。';
const OTHER_MATTER_UNVERIFIED = '原问中另有事项本轮未给出可核验的结论。';

/** 商品章节转成通用证据单元：出处带商品 ID、型号与版本。 */
function toProductUnit(section: ProductSection): EvidenceUnit {
  return {
    id: section.id,
    title: `${section.model} · ${section.title}`,
    excerpt: section.excerpt,
    source: {
      kind: 'product',
      id: section.id,
      title: `${section.model} · ${section.title}`,
      excerpt: section.excerpt,
      version: section.version,
      productId: section.productId,
      model: section.model,
      sectionId: section.sectionId
    }
  };
}

/** 商品事实原文：固定从本型号的版本化资料取规格与配件两片。 */
function productFacts(
  catalog: ProductCatalog,
  productId: string
): readonly ProductSection[] {
  return catalog.sections(productId).slice(0, PRODUCT_UNIT_LIMIT);
}

/**
 * 正文中的商品事实行：规格逐项用分号连成一行，配件去掉章节自带的前缀。
 *
 * 两行都在资料原文范围内换行/去前缀，不改写值、单位与数量。
 */
function productFactLine(section: ProductSection): string {
  const body =
    section.sectionId === 'spec'
      ? section.excerpt.replace(/\s*\r?\n\s*/gu, '；')
      : section.excerpt.replace(/^原装配件[：:]\s*/u, '');
  return `${section.model}的${section.title}：${body}`;
}

/** 把模型返回的一句正文压成单行并补句号，先统一出站保护，保证流式增量与终态文本逐字一致。 */
function asSentence(text: string): string {
  const flat = sanitizeOutboundText(text.replace(/\s*\r?\n\s*/gu, ' ')).trim();
  // 只有标点或空白的正文不承载事实，不能当作一句答复发布。
  if (!flat || !/[\p{L}\p{N}]/u.test(flat)) return '';
  return /[。！？.!?]$/u.test(flat) ? flat : `${flat}。`;
}

/** 复述去重：只比较承载事实的字符，避免同一句因标点/空白差异重复发布。 */
function factKey(text: string): string {
  return text.replace(/[\s，。；、：:！？!?.,]/gu, '').toLowerCase();
}

interface JointGenerationResult {
  /** 已通过核验的政策正文句子，按模型给出顺序。 */
  sentences: string[];
  /** 已核验的政策出处，按首句出现顺序。 */
  sources: FaqSource[];
  /** 模型是否明确表示证据不足。 */
  refused: boolean;
  /** 引文无法追溯而被丢弃的政策句数量：同属「本轮没有可核验结论」的缺口。 */
  rejectedPolicy: number;
  /** 是否有政策句通过核验并发布；有则可发布正文已经覆盖政策侧。 */
  policyAnswered: boolean;
  problem?: GenerationProblem;
}

/**
 * 一次生成同时带上商品与政策证据，并在发布前逐条核验引文。
 *
 * 商品事实由用例在调用前从资料原文给出，因此模型复述商品章节时只登记出处，
 * 不重复发布正文；政策结论必须通过引文核验才进入正文流。
 */
async function generateJoint(
  question: string,
  units: readonly EvidenceUnit[],
  allowedIds: readonly string[],
  factsText: string,
  deps: AnswerChatDeps,
  context: ContextualQueryContext | undefined,
  onSentence: (sentence: string, source: FaqSource) => boolean
): Promise<JointGenerationResult> {
  const sentences: string[] = [];
  const sources: FaqSource[] = [];
  let refused = false;
  let rejectedPolicy = 0;
  let policyAnswered = false;
  let problem: GenerationProblem | undefined;
  let invalidOutput = false;
  const factsKey = factKey(factsText);

  const accept = (generator: {
    status: 'answered';
    faqId: string;
    evidenceQuote: string;
    answer: string;
  }): void => {
    // 联合问答与政策链路共用同一出站保护：先遮盖再核验引用，无法安全展示时整句拒发。
    const answer = sanitizeOutboundText(generator.answer);
    const evidenceQuote = sanitizeOutboundText(generator.evidenceQuote);
    if (!answer || !evidenceQuote) {
      problem ??= 'answer_invalid';
      const unit = units.find((candidate) => candidate.id === generator.faqId);
      if ((unit?.source.kind ?? 'faq') !== 'product') rejectedPolicy += 1;
      return;
    }
    const validation = validateEvidenceGeneration(
      {
        status: 'answered',
        faqId: generator.faqId,
        evidenceQuote,
        answer
      },
      units,
      allowedIds
    );
    if (!validation.ok) {
      problem ??= validation.problem;
      // 被丢弃的句子同样是一个没答上的事项：政策句缺口要留限制说明。
      // 商品句只是复述本款事实、模板已逐字展示，不能因此改写成政策缺口。
      const unit = units.find((candidate) => candidate.id === generator.faqId);
      if ((unit?.source.kind ?? 'faq') !== 'product') rejectedPolicy += 1;
      return;
    }
    const source = validation.source as FaqSource;
    if (!sources.some((existing) => existing.id === source.id)) {
      sources.push(source);
    }
    // 已核验正文一律可发布；仅跳过与本轮商品事实逐字重复的复述，不按来源类型丢弃。
    const sentence = asSentence(validation.answer);
    if (!sentence) {
      invalidOutput = true;
      return;
    }
    if (sentences.includes(sentence)) return;
    const key = factKey(sentence);
    if (key && factsKey.includes(key)) return;
    if ((source.kind ?? 'faq') !== 'product') policyAnswered = true;
    sentences.push(sentence);
    if (!onSentence(sentence, source)) invalidOutput = true;
  };
  const verified = () => !problem && !invalidOutput && (sources.length > 0 || refused);

  const candidates = units.map((unit) => ({
    faqId: unit.id,
    title: unit.title,
    questionExamples: [...(unit.questionExamples ?? [])],
    excerpt: unit.excerpt
  }));
  const modelQuestion = redactPolicyText(question);

  try {
    // JSON 与 SSE 共用同一生成通道：只要客户端支持流式，就以逐句核验结果组装终态。
    // 否则同一题在两种入口会得到不同的模型输出与引用口径。
    const stream = deps.generate?.streamPolicy;
    if (deps.generate && stream) {
      const signal = deps.policyReply?.signal ?? new AbortController().signal;
      await stream.call(
        deps.generate,
        {
          wholeQuestion: true,
          items: [{ id: 'q1', question: modelQuestion, candidates }],
          ...(context ? { context } : {})
        },
        (item) => {
          if (item.id !== 'q1' || signal.aborted) return;
          if (item.status === 'insufficient_evidence') {
            refused = true;
            return;
          }
          accept(item);
        },
        signal,
        verified
      );
    } else if (deps.generate) {
      let validated = false;
      const receive = (generation: DeepSeekGeneration) => {
        if (generation.status === 'answered') accept(generation);
        else refused = true;
        validated = true;
        return verified();
      };
      const generation = await deps.generate.generate({
        question: modelQuestion,
        candidates,
        verify: receive,
        ...(context ? { context } : {})
      });
      if (!validated) receive(generation);
    } else {
      refused = true;
    }
  } catch (error) {
    // 上游故障必须可重试，不把技术细节或未核验正文交给顾客。
    throw new ChatUpstreamError(error instanceof DeepSeekError ? error.reason : 'unavailable');
  }

  return {
    sentences,
    sources,
    ...(problem ? { problem } : {}),
    refused,
    rejectedPolicy,
    policyAnswered
  };
}

/**
 * 联合问答的结果。
 *
 * `productId` 只在 answered 且本轮唯一确定的 SKU 时给出，供路由把「商品 + 已核验主题」
 * 写回咨询焦点；`policyTopic` 只在政策出处能映射到唯一公开主题时给出。
 * 其它结果都不写入新焦点，避免下一轮沿用未确认的对象。
 */
export interface JointAnswer {
  response: ChatResponse;
  decision: ProductMemoryDecision;
  productId?: string;
  policyTopic?: string;
}

export interface JointAnswerOptions {
  /** 已核实的咨询焦点；只在明确回指或家族内变体简称时才参与选款。 */
  focus?: ProductFocus;
}

/**
 * 本轮已核验政策出处的唯一公开主题。
 *
 * 出处必须全部能在公开语料里找到，且主题只有一个，才作为分类提示保存；
 * 多主题或无法映射时返回 undefined，由调用方只保留「政策焦点」而不任选其一。
 */
function uniquePolicyTopic(
  sources: readonly FaqSource[],
  corpus: readonly FaqEntry[]
): string | undefined {
  const topics = new Set<string>();
  for (const source of sources) {
    if (source.kind === 'product') continue;
    const entry = corpus.find(
      (candidate) => candidate.id === source.id && candidate.access !== 'restricted'
    );
    if (!entry) return undefined;
    topics.add(entry.topic);
  }
  return topics.size === 1 ? [...topics][0] : undefined;
}

/**
 * 单型号商品 + 政策的联合答复：两类证据进入同一次生成，商品事实先由资料原文确认。
 *
 * 商品对象与商品单问共用 `resolveProductTarget`：本轮唯一型号优先，其次焦点家族内的
 * 变体简称与明确回指；每轮只解析一次，政策检索仍只用本轮脱敏原问。
 * 两类来源并列返回；缺一侧时只陈述有据部分并说明限制，不确认个案资格、不写业务数据。
 */
export async function answerProductPolicyQuestion(
  question: string,
  catalog: ProductCatalog,
  deps: AnswerChatDeps,
  options: JointAnswerOptions = {}
): Promise<JointAnswer> {
  // 目录不可用、歧义、未收录与澄清都沿共享解析器的同一结果，不再第二次判型号。
  const target = resolveProductTarget(question, catalog, options);
  if (target.kind === 'unavailable') {
    return {
      response: {
        status: 'insufficient_evidence',
        message: '商品资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。'
      },
      decision: target.decision
    };
  }
  if (target.kind === 'ambiguous') {
    return {
      response: {
        status: 'insufficient_evidence',
        message: `同时出现多个型号（${target.candidates.join('、')}），请说明具体型号后重问。`
      },
      decision: target.decision
    };
  }
  if (target.kind === 'unresolved') {
    return {
      response: {
        status: 'insufficient_evidence',
        message: '请提供具体型号后再提问。'
      },
      decision: target.decision
    };
  }

  const sections = productFacts(catalog, target.productId);
  const productUnits = sections.map(toProductUnit);
  const productSources = productUnits.map((unit) => unit.source as FaqSource);

  // 直接保留原问精排顺序，精排不可用时沿用降级结果；权限、版本和日期仍在候选层核验。
  const corpus = deps.corpus ?? FAQ_CORPUS;
  deps.trace?.startSpan('retrieval.candidates', {});
  const timings = { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 };
  const collected = await collectGenerationCandidates(question, corpus, deps, timings, 'ranked');
  deps.trace?.addSpan(
    'retrieval.candidates',
    {
      requested: collected.route.requested,
      actualRoute: collected.route.actualRoute,
      degraded: collected.route.degraded,
      // 降级原因由路由判定给出，和普通问答一样在检索段如实导出。
      ...(collected.route.reason ? { reason: collected.route.reason } : {}),
      ...vectorTraceAttributes(collected.route.vector),
      candidateIds: [...collected.route.candidates],
      candidateCount: collected.route.candidates.length
    },
    timings.retrievalMs,
    timings.retrievalEndedAt || undefined
  );
  // 精排和普通政策问答一样补终态：成功或沿用融合顺序都要留下真实耗时与前后名次。
  // 只有实际进入过精排（collected.rerank 存在）才补记，未进入时不伪造一段精排。
  if (collected.rerank) {
    const { durationMs, scoresById: _scoresById, ...rerankAttributes } = collected.rerank;
    deps.trace?.addSpan('retrieval.rerank', rerankAttributes, durationMs);
  }
  // 未完成精排时沿用原始召回预算，避免把 BM25 或 RRF 的名次当作精排名次。
  const policyLimit = collected.rerank?.applied ? RERANKED_POLICY_LIMIT : CANDIDATE_BUDGET;
  const policyUnits = collected.entries.slice(0, policyLimit).map(toEvidenceUnit);

  if (productUnits.length === 0 && policyUnits.length === 0) {
    return {
      response: {
        status: 'insufficient_evidence',
        message: '商品资料与相关政策依据均不足，请提供具体型号或稍后重试。'
      },
      decision: target.decision
    };
  }

  const units = [...productUnits, ...policyUnits];
  // 白名单只用于诊断：实际进入模型的候选即可被引用，引文仍须是该片段原文。
  const allowedIds = units.map((unit) => unit.id);
  deps.trace?.addSpan(
    'evidence.selection',
    {
      candidateIds: units.map((unit) => unit.id),
      candidateCount: units.length,
      modelInputCandidateIds: units.map((unit) => unit.id)
    },
    timings.gateMs
  );

  const chunks: string[] = [];
  let published = '';
  const emit = (text: string): boolean => {
    if (!text) return false;
    // 核对每个实际可见前缀与累计正文，避免相邻帧接缝重新拼出受保护信息。
    const next = published + (chunks.length > 0 ? '\n' : '') + text;
    if (!isSafeOutboundText(next)) return false;
    if (chunks.length > 0) {
      chunks.push('\n');
      deps.policyReply?.onText('\n');
    }
    chunks.push(text);
    published = next;
    deps.policyReply?.onText(text);
    return true;
  };

  // 商品事实先于政策条件陈述：规格与配件都来自本型号同一目录版本。
  const facts = sections.map(productFactLine).join('\n');
  if (facts) emit(facts);

  const started = performance.now();
  const generated = await generateJoint(
    question, units, allowedIds, facts, deps, collected.contextualPlan?.context,
    emit
  );
  deps.trace?.addSpan(
    'generation.answer',
    {
      status: generated.sentences.length > 0 ? 'accepted' : 'clarify',
      modelInputCandidateIds: units.map((unit) => unit.id),
      ...(generated.problem ? { validationProblem: generated.problem } : {}),
      ...(generated.refused ? { generationReasonCode: 'model_insufficient_evidence' } : {})
    },
    performance.now() - started
  );

  if (generated.sentences.length === 0) {
    // 政策侧没有可核验证据时，只陈述有据的商品事实并明确联合结论不可给出。
    if (productUnits.length === 0) {
      return {
        response: {
          status: 'insufficient_evidence',
          message: '商品资料与相关政策依据均不足，请提供具体型号或稍后重试。'
        },
        decision: target.decision
      };
    }
    // 区分「本轮没有政策证据」与「有证据但没有可核验结论」，不推断政策是否覆盖该情形。
    emit(policyUnits.length === 0 ? NO_POLICY_BASIS : NO_VERIFIED_CONCLUSION);
  } else if (
    (generated.refused || generated.rejectedPolicy > 0) &&
    !generated.policyAnswered &&
    productUnits.length > 0
  ) {
    // 有正文时不能丢掉政策侧的限制说明，否则顾客只看到商品事实、看不到哪部分没答。
    // 但政策句已发布时，剩下的拒答多是同一事项的个案资格（如「能不能退」），
    // 再补一句「另有事项」只会制造噪声；被拒的商品句也不属于政策缺口。
    emit(OTHER_MATTER_UNVERIFIED);
  }

  // 部件是否属于该型号、是否影响退货资格，只由同一次生成的正文回答；服务端不追加语义结论。
  if (productUnits.length === 0) {
    emit('该型号的商品资料暂不完整，以上仅为政策条件。');
  }

  const sources: FaqSource[] = [];
  for (const source of [...productSources, ...generated.sources]) {
    if (!sources.some((existing) => existing.id === source.id)) sources.push(source);
  }
  const [source] = sources;
  if (!source) {
    return {
      response: {
        status: 'insufficient_evidence',
        message: '商品资料与相关政策依据均不足，请提供具体型号或稍后重试。'
      },
      decision: target.decision
    };
  }
  const policyTopic = uniquePolicyTopic(sources, corpus);
  return {
    response: {
      status: 'answered',
      answer: chunks.join(''),
      source,
      ...(sources.length > 1 ? { sources } : {})
    },
    decision: target.decision,
    // 只有本轮确实带出了商品出处，才把 SKU 写回焦点；缺商品资料的答复不能留下可沿用对象。
    ...(productSources.length > 0 ? { productId: target.productId } : {}),
    ...(policyTopic ? { policyTopic } : {})
  };
}
