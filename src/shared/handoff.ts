import { z } from 'zod';

export const handoffTicketSchema = z.object({
  ticketId: z.string(),
  state: z.enum(['waiting', 'in_progress', 'closed']),
  closeReason: z.enum(['demo_completed', 'visitor_withdrew']).nullable(),
  createdAt: z.number(),
  claimedAt: z.number().nullable(),
  closedAt: z.number().nullable(),
  flowKind: z.enum(['exchange', 'address']).nullable(),
  flowStep: z.string().nullable()
});
export type HandoffTicket = z.infer<typeof handoffTicketSchema>;
export const currentHandoffSchema = z.object({ ticket: handoffTicketSchema.nullable() });
export const handoffActionSchema = z.object({ action: z.enum(['claim', 'close', 'withdraw', 'resume']) }).strict();
export const handoffActionResponseSchema = z.object({ ticket: handoffTicketSchema, message: z.string() });
