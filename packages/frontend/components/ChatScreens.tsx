import { useEffect, useState } from 'react';
import { Workspace } from './Workspace';
import { Gate } from './Session';
import { NewChat } from './NewChat';
import { draft, recipients, validId } from '../lib/links';

export function AlloInboxScreen() {
  return (
    <Gate>
      <Workspace />
    </Gate>
  );
}

type DraftSource = {
  text?: string;
  to?: string;
  share?: boolean;
  /** Remove the source parameters once this signed-in session owns the draft. */
  onDraftAccepted?: () => void;
};

// Take the handoff below Gate. A guest can still sign in, but a reload or a
// different account cannot restore the original text from the address bar.
function useInitialDraft({ text, to, share, onDraftAccepted }: DraftSource) {
  const [initial] = useState(() => ({ text: draft(text), to: recipients(to), share }));
  useEffect(() => {
    if (text !== undefined || to !== undefined) onDraftAccepted?.();
  }, [text, to, onDraftAccepted]);
  return initial;
}

type ConversationProps = Pick<DraftSource, 'text' | 'onDraftAccepted'> & {
  id: string;
  messageId?: string;
};

function Conversation({ id, messageId, ...source }: ConversationProps) {
  const initial = useInitialDraft(source);
  return (
    <Workspace
      id={validId(id) ? id : undefined}
      focus={validId(messageId) ? messageId : undefined}
      initial={initial.text}
    />
  );
}

export function AlloConversationScreen(props: ConversationProps) {
  return (
    <Gate>
      <Conversation key={props.id} {...props} />
    </Gate>
  );
}

function Compose(source: DraftSource) {
  const initial = useInitialDraft(source);
  return <NewChat initial={initial.text} to={initial.to} share={initial.share} />;
}

export function AlloComposeScreen(props: DraftSource) {
  return (
    <Gate>
      <Compose {...props} />
    </Gate>
  );
}
