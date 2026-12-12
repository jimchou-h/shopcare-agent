import { z } from 'zod';

export const handoffTicketSchema = z.object({
  ticketId: z.string(),
  state: z.enum(['waiting', 'in_progress', 'closed']),
  closeReason: z.enum(['demo_completed', 'visitor_withdrew']).nullable(),
  createdAt: z.number(),
  claimedAt: z.number().nullable(),
  closedAt: z.number().nullable(),
  flowKind: z.enum(['exchange', 'address', 'return']).nullable(),
  flowStep: z.string().nullable()
});
export type HandoffTicket = z.infer<typeof handoffTicketSchema>;
export const currentHandoffSchema = z.object({ ticket: handoffTicketSchema.nullable() });
export const handoffActionSchema = z.object({ action: z.enum(['claim', 'close', 'withdraw', 'resume']) }).strict();
export const handoffActionResponseSchema = z.object({ ticket: handoffTicketSchema, message: z.string() });

export const HANDOFF_MESSAGE_TEXT_LIMIT = 500;

export const handoffSendMessageSchema = z.object({
  clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  text: z.string().trim().min(1).refine((value) => [...value].length <= HANDOFF_MESSAGE_TEXT_LIMIT)
}).strict();
export type HandoffSendMessage = z.infer<typeof handoffSendMessageSchema>;

const handoffCursorSchema = z.number().int().nonnegative();
const handoffSequenceSchema = z.number().int().positive();
const handoffSenderSchema = z.enum(['customer', 'agent']);
export type HandoffSender = z.infer<typeof handoffSenderSchema>;

export const handoffMessageSchema = z.object({
  messageId: z.string(),
  ticketId: z.string(),
  sender: handoffSenderSchema,
  text: z.string(),
  sequence: handoffSequenceSchema,
  sentAt: z.number().int().nonnegative()
});
export type HandoffMessage = z.infer<typeof handoffMessageSchema>;

export const handoffSendMessageResponseSchema = z.object({ message: handoffMessageSchema });

export const handoffConversationSchema = z.object({
  ticket: handoffTicketSchema.nullable(),
  messages: z.array(handoffMessageSchema),
  cursor: handoffCursorSchema
});
export type HandoffConversation = z.infer<typeof handoffConversationSchema>;

export const handoffHistorySchema = z.object({
  tickets: z.array(handoffTicketSchema),
  nextCursor: z.string().nullable()
});
export type HandoffHistory = z.infer<typeof handoffHistorySchema>;

export const handoffMessageHistorySchema = z.object({
  messages: z.array(handoffMessageSchema),
  nextCursor: handoffSequenceSchema.nullable()
});
export type HandoffMessageHistory = z.infer<typeof handoffMessageHistorySchema>;

export const handoffEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ticket'), sequence: handoffSequenceSchema, ticket: handoffTicketSchema }),
  z.object({ type: z.literal('message'), sequence: handoffSequenceSchema, message: handoffMessageSchema }),
  z.object({ type: z.literal('reset') }),
  z.object({ type: z.literal('terminal'), reason: z.literal('session_required') })
]);
export type HandoffEvent = z.infer<typeof handoffEventSchema>;
