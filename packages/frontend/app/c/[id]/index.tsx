import { useRoute } from 'expo-router';
import type { RouteProp } from 'expo-router/react-navigation';
import { Gate } from '@/components/Session';
import { Workspace } from '@/components/Workspace';
import { draft } from '@/lib/links';

type ConversationRoute = RouteProp<
  Record<'c/[id]/index' | 'c/[id]/[messageId]', { id: string; messageId?: string; text?: string }>
>;

export default function Conversation() {
  // Read the parsed draft before useLocalSearchParams decodes literal escapes again.
  const { id, messageId, text } = useRoute<ConversationRoute>().params;
  return (
    <Gate>
      <Workspace id={id} focus={messageId} initial={draft(text)} />
    </Gate>
  );
}
