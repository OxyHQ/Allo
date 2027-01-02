import { Gate } from '@/components/Session';
import { CallHistory } from '@/components/calls/CallHistory';

export default function CallsHistory() {
  return (
    <Gate>
      <CallHistory />
    </Gate>
  );
}
