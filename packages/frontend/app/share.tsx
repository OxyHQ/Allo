import { router, useIsFocused, useRoute } from 'expo-router';
import type { RouteProp } from 'expo-router/react-navigation';
import { AlloComposeScreen } from '@/components/ChatScreens';

type ShareRoute = RouteProp<{ share: { text?: string; to?: string } | undefined }>;

function clearShare() {
  router.setParams({ text: undefined, to: undefined });
}

export default function Share() {
  const focused = useIsFocused();
  // The router has decoded the query once. Preserve literal escapes in shared URLs.
  const { params } = useRoute<ShareRoute>();
  return (
    <AlloComposeScreen
      text={params?.text}
      to={params?.to}
      share
      onDraftAccepted={focused ? clearShare : undefined}
    />
  );
}
