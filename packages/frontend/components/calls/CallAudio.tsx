import type { CallMediaSnapshot } from '@/lib/calls/mediaState';
/** Native WebRTC owns audio playout; RTCView must never create a second player. */
export function CallAudio(_props: { remote: CallMediaSnapshot['remote'] }) {
  return null;
}
