import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Button } from '@oxy.so/bloom/button';
import { ResponsiveGrid } from '@oxy.so/bloom/grid';
import { useContainerWidth } from '@oxy.so/bloom/hooks';
import { GroupedSection, GroupedSectionItem } from '@oxy.so/bloom/grouped-section';
import { RiArrowRightUpLine } from '@oxy.so/bloom/icons/RiArrowRightUpLine';
import { RiAttachmentLine } from '@oxy.so/bloom/icons/RiAttachmentLine';
import { RiChat3Line } from '@oxy.so/bloom/icons/RiChat3Line';
import { RiImageLine } from '@oxy.so/bloom/icons/RiImageLine';
import { RiLinksLine } from '@oxy.so/bloom/icons/RiLinksLine';
import { Text } from '@oxy.so/bloom/typography';
import { useTheme } from '@oxy.so/bloom/theme';
import { profileHistory } from '@/lib/chat/profile';
import type { Conversation } from '@/lib/chat/record';
import { AttachmentLink } from '../Attachments';
import { useChats } from '../Session';

export function ProfileMedia({ room }: { room?: Conversation }) {
  const { chat, state } = useChats();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { width, onLayout } = useContainerWidth();
  const [photosShown, morePhotos] = useState(6);
  const [filesShown, moreFiles] = useState(4);
  const [linksShown, moreLinks] = useState(4);
  const { photos, files, links } = useMemo(
    () => profileHistory(room, state.messages),
    [room, state.messages],
  );
  const album = useMemo(() => photos.map((item) => item.file), [photos]);
  const tileSize = width ? Math.max(70, Math.floor((width - 8) / 3)) : 92;
  if (!chat || room?.request || room?.channelId) return null;
  const more = t('profileUI.more');
  const glyph = { width: 20, height: 20, fill: colors.textSecondary };
  const inChat = (event: string, name: string, overPhoto = false) =>
    room ? (
      <Button
        appearance={overPhoto ? 'solid' : 'plain'}
        tone={overPhoto ? 'neutral' : undefined}
        icon={RiChat3Line}
        accessibilityLabel={t('profileUI.viewInChat', { name })}
        onPress={() =>
          router.push({
            pathname: '/c/[id]/[messageId]',
            params: { id: room.id, messageId: event },
          })
        }
      />
    ) : null;
  return (
    <>
      {photos.length ? (
        <View className="gap-2" onLayout={onLayout}>
          <Text variant="headline-semibold" accessibilityRole="header">
            {t('allo.inbox.photos')}
          </Text>
          <ResponsiveGrid maxColumns={3} minItemWidth={70} gap={4}>
            {photos.slice(0, photosShown).map(({ event, file }) => (
              <View
                key={event}
                style={{
                  alignSelf: 'center',
                  width: tileSize,
                  minHeight: tileSize,
                  alignItems: 'center',
                }}
              >
                <AttachmentLink file={file} chat={chat} compact album={album} maxWidth={tileSize} />
                <View style={{ position: 'absolute', end: 4, bottom: 4 }}>
                  {inChat(event, file.name || t('allo.attachment.photo'), true)}
                </View>
              </View>
            ))}
          </ResponsiveGrid>
          {photos.length > photosShown ? (
            <Button appearance="plain" onPress={() => morePhotos((n) => n + 12)}>
              {more}
            </Button>
          ) : null}
        </View>
      ) : null}
      {!photos.length || !files.length || !links.length ? (
        <GroupedSection variant="filled">
          {!photos.length ? (
            <GroupedSectionItem
              icon={<RiImageLine {...glyph} />}
              title={t('allo.inbox.photos')}
              value="0"
              showChevron={false}
            />
          ) : null}
          {!files.length ? (
            <GroupedSectionItem
              icon={<RiAttachmentLine {...glyph} />}
              title={t('allo.profile.files')}
              value="0"
              showChevron={false}
            />
          ) : null}
          {!links.length ? (
            <GroupedSectionItem
              icon={<RiLinksLine {...glyph} />}
              title={t('allo.profile.links')}
              value="0"
              showChevron={false}
            />
          ) : null}
        </GroupedSection>
      ) : null}
      {files.length && room ? (
        <GroupedSection variant="filled" title={t('allo.profile.files')}>
          {files.slice(0, filesShown).map(({ event, file }) => (
            <GroupedSectionItem
              key={event}
              title={file.name || t('allo.attachment.file')}
              showChevron={false}
              content={<AttachmentLink chat={chat} file={file} />}
              rightElement={inChat(event, file.name || t('allo.attachment.file'))}
            />
          ))}
          {files.length > filesShown ? (
            <GroupedSectionItem
              title={more}
              showChevron={false}
              onPress={() => moreFiles((n) => n + 12)}
            />
          ) : null}
        </GroupedSection>
      ) : null}
      {links.length ? (
        <GroupedSection variant="filled" title={t('allo.profile.links')}>
          {links.slice(0, linksShown).map(({ url, event }) => (
            <GroupedSectionItem
              key={url.href}
              title={url.host}
              showChevron={false}
              content={
                <View className="gap-1">
                  <View style={{ alignSelf: 'flex-start', maxWidth: '100%' }}>
                    <Button
                      appearance="plain"
                      trailingIcon={RiArrowRightUpLine}
                      href={url.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      accessibilityLabel={url.href}
                    >
                      {url.host}
                    </Button>
                  </View>
                  <Text
                    variant="body-2-regular"
                    numberOfLines={2}
                    style={{ color: colors.textSecondary }}
                  >
                    {url.href}
                  </Text>
                </View>
              }
              rightElement={inChat(event, url.host)}
            />
          ))}
          {links.length > linksShown ? (
            <GroupedSectionItem
              title={more}
              showChevron={false}
              onPress={() => moreLinks((n) => n + 12)}
            />
          ) : null}
        </GroupedSection>
      ) : null}
    </>
  );
}
