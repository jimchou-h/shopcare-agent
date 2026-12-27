import { buildApp } from '../../../../../reports/commerce-browser-candidate-snapshot/src/server/app.ts';
import { retrieveFaq } from '../../../../../reports/commerce-browser-candidate-snapshot/src/server/faq/retrieve.ts';
import { resolveProductModel } from '../../../../../reports/commerce-browser-candidate-snapshot/src/server/products/catalog.ts';
import { productCatalog } from '../../../../../reports/commerce-browser-candidate-snapshot/src/server/products/corpus.ts';

// 人工体验只使用本轮实际入选的公开条款，歧义和缺证交回原有处理。
function answer({ question, candidates }: {
  question: string;
  candidates: readonly { faqId: string; excerpt: string }[];
}) {
  const match = retrieveFaq(question);
  if (match.status === 'matched' && match.entry.access !== 'restricted') {
    const selected = candidates.find(candidate => candidate.faqId === match.entry.id);
    if (selected) return {
      status: 'answered' as const, faqId: selected.faqId,
      answer: match.entry.answer, evidenceQuote: selected.excerpt
    };
  }
  return { status: 'insufficient_evidence' as const };
}

const app = buildApp({
  config: {
    chatMode: 'deepseek', deepseekApiKey: 'sk-synthetic-only',
    policyAnswerChain: 'simplified', retrievalStrategy: 'rule',
    databasePath: process.env.DATABASE_PATH,
    orderMcpUrl: 'http://127.0.0.1:' + process.env.MCP_PORT + '/mcp',
    mcpInternalToken: 'browser-test-internal-token', delegationSecret: 'browser-test-delegation-secret'
  },
  semanticSafetyEnabled: false,
  handoffClassifier: {
    async classify(input) {
      const question = typeof input === 'string' ? input : input.question;
      if (retrieveFaq(question).status !== 'none') return 'policy';
      if (resolveProductModel(question, productCatalog()).status !== 'unresolved') return 'product_qa';
      return 'clarify';
    }
  },
  generate: {
    generate: async input => answer(input),
    async streamPolicy(input, onItem) {
      for (const item of input.items) await onItem({ id: item.id, ...answer(item) });
    }
  }
});
await app.listen({host:'127.0.0.1',port:Number(process.env.PORT)});
console.log('synthetic stub API ready');
