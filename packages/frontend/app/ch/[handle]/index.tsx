import { useLocalSearchParams, useIsFocused } from 'expo-router';
import { ChannelScreen } from '@/components/ChannelScreen';

export default function Channel() {
  const { handle, postId } = useLocalSearchParams<{ handle: string; postId?: string }>();
  const focused = useIsFocused();
  return <ChannelScreen handle={handle} postId={postId} focused={focused} />;
}
