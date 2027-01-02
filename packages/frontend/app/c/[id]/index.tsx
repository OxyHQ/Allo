import { router, useRoute, useIsFocused } from 'expo-router';
import type { RouteProp } from 'expo-router/react-navigation';
import { CallRequest } from '@/components/calls/CallRequest';
import { validId } from '@/lib/links';
import { AlloConversationScreen } from '@/components/ChatScreens';

type ConversationRoute = RouteProp<
  Record<
    'c/[id]/index' | 'c/[id]/[messageId]',
    { id: string; messageId?: string; text?: string; call?: string }
  >
>;

function clearDraft() {
  router.setParams({ text: undefined });
}

export default function Conversation() {
  // Read the parsed draft before useLocalSearchParams decodes literal escapes again.
  const focused = useIsFocused();
  const { id, messageId, text, call } = useRoute<ConversationRoute>().params;
  return (
    <>
      <AlloConversationScreen
        id={id}
        messageId={messageId}
        text={text}
        onDraftAccepted={focused ? clearDraft : undefined}
      />
      {focused && validId(id) && !messageId && !text && (call === 'voice' || call === 'video') ? (
        <CallRequest key={id} id={id} mode={call} />
      ) : null}
    </>
  );
}
