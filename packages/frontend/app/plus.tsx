import { router } from 'expo-router';
import { Page } from '@/components/State';
import { Plus } from '@/components/Preferences';
export default function PlusRoute() {
  return (
    <Page title="Allo Plus" onBack={() => router.replace('/settings')}>
      <Plus />
    </Page>
  );
}
