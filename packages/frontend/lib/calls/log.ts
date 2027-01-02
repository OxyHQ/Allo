import type { TFunction } from 'i18next';
import { mediaTime } from '../files/media';
import type { Message } from '../chat/record';

export function callLabel(t: TFunction, item: Message, self: string) {
  const call = item.call;
  if (!call) return '';
  const byMe = item.sender === self;
  const kind = t(`calls.${call.mode}`);
  if (call.outcome === 'answered')
    return call.durationMs ? [kind, mediaTime(call.durationMs / 1000)].join(' · ') : kind;
  const noun = t(`calls.log.${call.mode}`);
  if (call.outcome === 'not_answered')
    return t(byMe ? 'calls.log.noAnswer' : 'calls.log.missed', { kind: byMe ? kind : noun });
  if (call.outcome === 'declined')
    return t(byMe ? 'calls.log.declined' : 'calls.log.declinedByThem', {
      kind: byMe ? noun : kind,
    });
  return t(`calls.log.${call.outcome}`, { kind });
}
