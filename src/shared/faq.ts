import { z } from 'zod';

/**
 * 回答所依据的 FAQ 出处，字段来自同一条语料。
 * 问答响应与换货摘要都内嵌它，页面据此展示引用与版本，便于核对回答依据。
 */
export const faqSourceSchema = z.object({
  /** 稳定条目 ID：政策为条款 ID，商品为 `product:<productId>:<sectionId>`。 */
  id: z.string(),
  title: z.string(),
  /** 直接支持结论的政策原文摘录，或商品资料的章节原文。 */
  excerpt: z.string(),
  /** 语料版本，便于演示环境核对回答依据。 */
  version: z.string(),
  /**
   * 来源类型。缺省视为 `faq`，保持既有政策出处与响应字段不变；
   * 商品出处显式为 `product`，并携带 productId / model / sectionId。
   */
  kind: z.enum(['faq', 'product']).optional(),
  productId: z.string().optional(),
  model: z.string().optional(),
  sectionId: z.string().optional()
});

export type FaqSource = z.infer<typeof faqSourceSchema>;
