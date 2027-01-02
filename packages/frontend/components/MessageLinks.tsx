import { openExternal } from '@oxy.so/bloom/hooks';
import { messageEntities, type MessageEntity } from '@oxy.so/bloom/message-bubble';
import { Platform, Text as TextRun } from 'react-native';
import { messageHref } from '@/lib/chat/messageLinks';

function stop(event: { stopPropagation(): void }) {
  event.stopPropagation();
}

// A nested text run inherits the balloon's ink on either side. On web keep the
// anchor (selection, copy address, keyboard, new tabs) and own its entire press.
function renderLink(href: string, text: string) {
  return (
    <TextRun
      accessibilityRole="link"
      style={{ textDecorationLine: 'underline' }}
      {...(Platform.OS === 'web'
        ? {
            href,
            hrefAttrs: { target: '_blank', rel: 'noopener noreferrer' },
            onContextMenu: stop,
            onMouseDown: stop,
            onStartShouldSetResponder: () => true,
          }
        : undefined)}
      onPress={(event) => {
        event.stopPropagation();
        if (Platform.OS !== 'web') openExternal(href);
      }}
    >
      {text}
    </TextRun>
  );
}

/** Keep Bloom's single accessible button on bubbles without an interactive span. */
export function messageLinksRenderer(text: string) {
  if (!text.includes('://') && !text.includes('www.')) return;
  const links = new Map<number, string>();
  for (const entity of messageEntities(text)) {
    if (entity.type !== 'link') continue;
    const href = messageHref(entity.text, text[entity.start - 1]);
    if (href) links.set(entity.start, href);
  }
  if (!links.size) return;
  return (entity: MessageEntity) => {
    const href = links.get(entity.start);
    return href ? renderLink(href, entity.text) : undefined;
  };
}
