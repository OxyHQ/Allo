import { useRoute } from 'expo-router';
import type { RouteProp } from 'expo-router/react-navigation';
import { Gate } from '@/components/Session';
import { NewChat } from '@/components/NewChat';
import { draft, recipients } from '@/lib/links';

type ShareRoute = RouteProp<{ share: { text?: string; to?: string } | undefined }>;

export default function Share() {
  // The router has decoded the query once. Preserve literal escapes in shared URLs.
  const { params } = useRoute<ShareRoute>();
  return (
    <Gate>
      <NewChat initial={draft(params?.text)} to={recipients(params?.to)} share />
    </Gate>
  );
}
