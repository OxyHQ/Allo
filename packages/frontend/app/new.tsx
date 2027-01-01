import { Gate } from '@/components/Session';
import { NewChat } from '@/components/NewChat';

export default function New() {
  return (
    <Gate>
      <NewChat />
    </Gate>
  );
}
