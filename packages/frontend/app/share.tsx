import { useLocalSearchParams } from 'expo-router';
import { Gate } from '@/components/Session';
import { NewChat } from '@/components/NewChat';
import { draft, recipients } from '@/lib/links';

export default function Share() {
  const { text, to } = useLocalSearchParams<{ text?: string; to?: string }>();
  return (
    <Gate>
      <NewChat initial={draft(text)} to={recipients(to)} share />
    </Gate>
  );
}
