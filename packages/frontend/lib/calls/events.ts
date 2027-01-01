import type { callMessageSchema, callLogMessageSchema } from '@allo/shared-types';

export type CallMessage = ReturnType<typeof callMessageSchema.parse>;
export type CallLog = ReturnType<typeof callLogMessageSchema.parse>;
export type Signal = {
  kind: 'signal';
  conversationId: string;
  message: CallMessage;
  sender: { accountId: string; instanceId: string };
};
export type CallDeviceEvent =
  | Signal
  | { kind: 'closed' }
  | { kind: 'membership'; conversationId: string }
  | { kind: 'incoming' | 'updated'; payload: unknown };
