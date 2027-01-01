import { useLocalSearchParams } from 'expo-router';
import { Gate } from '@/components/Session';
import { Workspace } from '@/components/Workspace';
import { draft } from '@/lib/links';

export default function Conversation() {
  const { id, messageId, text } = useLocalSearchParams<{
    id: string;
    messageId?: string;
    text?: string;
  }>();
  return (
    <Gate>
      <Workspace id={id} focus={messageId} initial={draft(text)} />
    </Gate>
  );
}
