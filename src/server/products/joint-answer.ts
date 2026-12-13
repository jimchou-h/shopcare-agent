import {
  ChatUpstreamError,
  collectGenerationCandidates,
  type AnswerChatDeps
} from '../chat/answer-question.js';
import { FAQ_CORPUS, type FaqEntry } from '../faq/corpus.js';
import { DeepSeekError, type DeepSeekGeneration } from '../deepseek/client.js';
import { redactPolicyText } from '../guardrails/redact.js';
import {
  toEvidenceUnit,
  validateEvidenceGeneration,
  type EvidenceUnit,
  type GenerationProblem
} from '../chat/validate-generation.js';
import type { ChatResponse } from '../../shared/chat.js';
import type { FaqSource } from '../../shared/faq.js';
import { resolveProductModel, type ProductIndex, type ProductSection } from './build.js';

/** 两类证据各留预算：商品最多 2 片、政策最多 3 片，单轮总量不超过 5。 */
const PRODUCT_UNIT_LIMIT = 2;
const POLICY_UNIT_LIMIT = 3;

/** 与单型号问答共享的配件关键词，只用于挑出本轮要展示的已核实片段。 */
const ACCESSORY_HINTS = /配件|原装|充电线|充电盒|耳塞|充电|丢了|缺少/u;

/** 可被点名的部件类型；清单明确列全时可据此对照是否属于该型号。 */
const PART_TOKENS =
  /充电器|充电头|充电线|充电盒|数据线|耳塞|耳帽|收纳袋|收纳包|说明书|保护壳|保护套|贴膜|钢化膜|电池|麦克风|挂绳|支架/u;

/**
 * 部件类型前的通用修饰语：它们不描述具体部件，不能作为「被点名的部件」前缀。
 * 例如「L1 的原配充电线」里，可对照的部件就是「充电线」本身。
 */
const GENERIC_PART_PREFIX = /原配|原装|标配|随附|随机|配套|官方/u;

/**
 * 找出问句点名、但本型号资料未列出的完整部件描述。
 *
 * 只比对「部件类型 + 紧邻前缀」组成的完整短语（如「USB-C 充电线」），
 * 而不是单独的类型词：L1 Pro 只有磁吸充电线时，问 USB-C 充电线不能算命中。
 * 清单明确列全时可对照是否属于该型号，未列出的部件不据此认定原装或推断资格。
 */
function unlistedPart(
  question: string,
  sections: readonly ProductSection[],
  aliases: readonly string[]
): string | undefined {
  const normalize = (text: string): string => text.replace(/\s+/gu, '');
  const material = normalize(sections.map((section) => section.excerpt).join('\n'));
  const mentions = question.match(PART_TOKENS) ?? [];
  for (const token of mentions) {
    const at = question.indexOf(token);
    if (at < 0) continue;
    // 取类型词前紧邻的描述（到标点/空白/型号名为止），组成被点名的完整部件。
    const prefix = question.slice(Math.max(0, at - 12), at);
    const segments = prefix.split(/[\s，,。、；;？?！!]/u).filter(Boolean);
    // 先去掉虚词与通用修饰语，再判断前缀是否只是型号名；否则会得到「的原配充电线」这类残句。
    const cleaned = (segments.at(-1) ?? '')
      .replace(GENERIC_PART_PREFIX, '')
      .replace(/^[的之]/u, '');
    const named = !cleaned || aliases.some((alias) => cleaned === alias || cleaned.endsWith(alias))
      ? token
      : `${cleaned}${token}`;
    if (!material.includes(normalize(named))) return named;
  }
  return undefined;
}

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

/** 商品事实原文：只来自本型号的版本化资料。 */
function productFacts(question: string, index: ProductIndex, productId: string): ProductSection[] {
  const own = index.sections.filter((section) => section.productId === productId);
  if (ACCESSORY_HINTS.test(question)) {
    const accessories = own.filter((section) => section.sectionId === 'accessories');
    if (accessories.length > 0) return accessories;
  }
  return own;
}

/** 把模型返回的一句正文压成单行并补句号，保证流式增量与终态文本逐字一致。 */
function asSentence(text: string): string {
  const flat = redactPolicyText(text.replace(/\s*\r?\n\s*/gu, ' ')).trim();
  if (!flat) return '';
  return /[。！？.!?]$/u.test(flat) ? flat : `${flat}。`;
}

interface JointGenerationResult {
  /** 已通过核验的政策正文句子，按模型给出顺序。 */
  sentences: string[];
  /** 已核验的政策出处，按首句出现顺序。 */
  sources: FaqSource[];
  /** 模型是否明确表示证据不足。 */
  refused: boolean;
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
  deps: AnswerChatDeps,
  onSentence: (sentence: string, source: FaqSource) => void
): Promise<JointGenerationResult> {
  const sentences: string[] = [];
  const sources: FaqSource[] = [];
  let refused = false;
  let problem: GenerationProblem | undefined;

  const accept = (candidate: {
    status: 'answered';
    faqId: string;
    evidenceQuote: string;
    answer: string;
  }): void => {
    const validation = validateEvidenceGeneration(
      {
        status: 'answered',
        faqId: candidate.faqId,
        evidenceQuote: candidate.evidenceQuote,
        answer: candidate.answer
      },
      units,
      allowedIds
    );
    if (!validation.ok) {
      problem ??= validation.problem;
      return;
    }
    const source = validation.source as FaqSource;
    if (!sources.some((existing) => existing.id === source.id)) {
      sources.push(source);
    }
    // 商品章节的原文已在本轮开头给出，模型复述不重复发布。
    if (source.kind === 'product') return;
    const sentence = asSentence(validation.answer);
    if (!sentence || sentences.includes(sentence)) return;
    sentences.push(sentence);
    onSentence(sentence, source);
  };

  const candidates = units.map((unit) => ({
    faqId: unit.id,
    title: unit.title,
    questionExamples: [] as string[],
    excerpt: unit.excerpt
  }));
  const modelQuestion = redactPolicyText(question);

  try {
    if (deps.policyReply && deps.generate?.streamPolicy) {
      // 有流式入口时边生成边核验：每句通过引文校验后立即发布，不等终态。
      const stream = deps.generate.streamPolicy;
      await stream.call(
        deps.generate,
        { wholeQuestion: true, items: [{ id: 'q1', question: modelQuestion, candidates }] },
        (item) => {
          if (item.id !== 'q1' || deps.policyReply?.signal.aborted) return;
          if (item.status === 'insufficient_evidence') {
            refused = true;
            return;
          }
          accept(item);
        },
        deps.policyReply.signal
      );
    } else if (deps.generate) {
      const generation = await deps.generate.generate({ question: modelQuestion, candidates });
      if (generation.status === 'answered') {
        accept(generation);
      } else {
        refused = true;
      }
    } else {
      refused = true;
    }
  } catch (error) {
    // 上游故障必须可重试，不把技术细节或未核验正文交给顾客。
    throw new ChatUpstreamError(error instanceof DeepSeekError ? error.reason : 'unavailable');
  }

  return { sentences, sources, ...(problem ? { problem } : {}), refused };
}

/**
 * 单型号商品 + 政策的联合答复：两类证据进入同一次生成，商品事实先由资料原文确认。
 *
 * 两类来源并列返回；缺一侧时只陈述有据部分并说明限制，不确认个案资格、不写业务数据。
 */
export async function answerProductPolicyQuestion(
  question: string,
  index: ProductIndex,
  deps: AnswerChatDeps
): Promise<ChatResponse> {
  // 索引声明版本与各片段版本不一致时按资料不可用处理，不混用旧版本出处。
  const versionMismatch = index.sections.some((section) => section.version !== index.version);
  if (index.problems.length > 0 || versionMismatch) {
    return {
      status: 'insufficient_evidence',
      message: '商品资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。'
    };
  }

  const resolution = resolveProductModel(question, index);
  if (resolution.status !== 'resolved') {
    const message =
      resolution.status === 'ambiguous'
        ? `同时出现多个型号（${resolution.candidates.join('、')}），请说明具体型号后重问。`
        : '请提供具体型号后再提问。';
    return { status: 'insufficient_evidence', message };
  }

  const sections = productFacts(question, index, resolution.productId).slice(0, PRODUCT_UNIT_LIMIT);
  const productUnits = sections.map(toProductUnit);
  const productSources = productUnits.map((unit) => unit.source as FaqSource);

  // 政策侧复用既有召回、硬过滤与候选择优，只取前 3 条，给商品证据留出预算。
  deps.trace?.startSpan('retrieval.candidates', {});
  const timings = { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 };
  const collected = await collectGenerationCandidates(
    question,
    deps.corpus ?? FAQ_CORPUS,
    deps,
    timings
  );
  deps.trace?.addSpan(
    'retrieval.candidates',
    {
      requested: collected.route.requested,
      actualRoute: collected.route.actualRoute,
      degraded: collected.route.degraded,
      candidateIds: [...collected.route.candidates],
      candidateCount: collected.route.candidates.length
    },
    timings.retrievalMs,
    timings.retrievalEndedAt || undefined
  );
  const policyUnits = collected.entries.slice(0, POLICY_UNIT_LIMIT).map((entry: FaqEntry) =>
    toEvidenceUnit(entry)
  );

  if (productUnits.length === 0 && policyUnits.length === 0) {
    return {
      status: 'insufficient_evidence',
      message: '商品资料与相关政策依据均不足，请提供具体型号或稍后重试。'
    };
  }

  const units = [...productUnits, ...policyUnits];
  const allowedIds = [...productUnits.map((unit) => unit.id), ...collected.allowedEntryIds];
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
  const emit = (text: string): void => {
    if (!text) return;
    if (chunks.length > 0) {
      chunks.push('\n');
      deps.policyReply?.onText('\n');
    }
    chunks.push(text);
    deps.policyReply?.onText(text);
  };

  // 商品事实先于政策条件陈述：原装部件由本型号资料确认，政策只解释适用条件。
  const facts = sections
    .map((section) => `${section.model}的${section.title}：${section.excerpt}`)
    .join('\n');
  if (facts) emit(facts);

  const started = performance.now();
  const generated = await generateJoint(question, units, allowedIds, deps, (sentence) => {
    emit(sentence);
  });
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
        status: 'insufficient_evidence',
        message: '商品资料与相关政策依据均不足，请提供具体型号或稍后重试。'
      };
    }
    // 区分「政策没有这类说明」「本轮没拿到可核验结论」和「本轮没有政策证据」，不混成一句。
    emit(
      policyUnits.length === 0
        ? '关于退货条件，现有政策依据不足，无法确认该部件是否影响退货资格。'
        : generated.refused
          ? '关于退货条件，现有政策没有说明该情形，无法确认该部件是否影响退货资格。'
          : '关于退货条件，本轮未给出可核验的政策结论，无法确认该部件是否影响退货资格。'
    );
  }

  // 点名的部件不在该型号清单里时，不给确定的合并结论：只陈述有据事实并说明限制。
  const modelAliases = index.products
    .filter((product) => product.productId === resolution.productId)
    .flatMap((product) => [product.model, ...product.aliases]);
  const missingPart = unlistedPart(question, sections, modelAliases);
  if (missingPart) {
    emit(
      `资料未列出「${missingPart}」，无法确认它是否为${resolution.model}的原装配件，因此不能据此判断退货资格。`
    );
  }
  if (productUnits.length === 0) {
    emit('该型号的商品资料暂不完整，以上仅为政策条件，无法确认所问部件是否为原装配件。');
  }

  const sources: FaqSource[] = [];
  for (const source of [...productSources, ...generated.sources]) {
    if (!sources.some((existing) => existing.id === source.id)) sources.push(source);
  }
  const [source] = sources;
  if (!source) {
    return {
      status: 'insufficient_evidence',
      message: '商品资料与相关政策依据均不足，请提供具体型号或稍后重试。'
    };
  }
  return {
    status: 'answered',
    answer: chunks.join(''),
    source,
    ...(sources.length > 1 ? { sources } : {})
  };
}
