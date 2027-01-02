import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { AppState, Platform, View, useWindowDimensions } from 'react-native';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useTheme } from '@oxy.so/bloom/theme';
import { TOAST_LAYER_Z } from '@oxy.so/bloom/overlay';
import { Avatar } from '@oxy.so/bloom/avatar';
import { AvatarGroup } from '@oxy.so/bloom/avatar-group';
import {
  CallMinimisedPill,
  CallScreen,
  GroupCallGrid,
  IncomingCallScreen,
  type CallMode,
  type CallPipCorner,
} from '@oxy.so/bloom/call-ui';
import type { AlloChat } from '@/lib/chat/chat';
import { groupTitle } from '@/lib/chat/mailbox';
import { CallRuntime } from '@/lib/calls/runtime';
import { watchCallCamera } from '@/lib/calls/backgroundCamera';
import type { CallView } from '@/lib/calls/service';
import { createCallMedia, type WebRtcCallMedia } from '@/lib/calls/webrtc';
import { mediaTime } from '@/lib/files/media';
import { usePeople } from '@/lib/people/usePeople';
import { chatPath } from '@/lib/links';
import { Notice } from '../State';
import { CallAudio } from './CallAudio';
import { CallVideo } from './CallVideo';
import { CallStage } from './CallStage';

type Client = {
  chat: AlloChat;
  runtime: CallRuntime;
  media: WebRtcCallMedia;
  camera: ReturnType<typeof watchCallCamera>;
};
type Actions = { active: boolean; start?: (id: string, mode: CallMode) => void };
const Context = createContext<Actions>({ active: false });
export const useCalls = () => useContext(Context);
const empty = () => null;
const noop = () => () => {};

// A call belongs to exactly one signed-in device. Navigation can minimise its
// stage, but never recreate a peer connection or another audio player.
export function Calls({ chat, children }: { chat: AlloChat | null; children: ReactNode }) {
  const [client, setClient] = useState<Client>();
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const theme = useTheme();
  const fail = useCallback(
    (error?: unknown) =>
      setError(
        error instanceof Error && error.message === 'call_in_another_tab'
          ? 'calls.otherTab'
          : 'calls.failed',
      ),
    [],
  );
  useEffect(() => {
    if (!chat) return;
    const media = createCallMedia();
    const runtime = new CallRuntime(chat, media);
    const camera = watchCallCamera(runtime, Platform.OS === 'web' ? undefined : AppState, fail);
    setClient({ chat, runtime, media, camera });
    return () => {
      camera.stop();
      runtime.stop();
    };
  }, [chat, fail]);
  const current = client?.chat === chat ? client : undefined;
  const runtime = current?.runtime;
  const view = useSyncExternalStore(runtime?.subscribe ?? noop, runtime?.current ?? empty, empty);
  const active = Boolean(view && view.phase !== 'ended');
  useEffect(() => {
    if (view?.phase === 'ended' && view.endReason === 'failed')
      setError(
        view.endNotice === 'membership_changed' ? 'calls.membershipChanged' : 'calls.failed',
      );
  }, [view]);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(''), 5500);
    return () => clearTimeout(timer);
  }, [error]);
  const start =
    current && !active && !starting
      ? (id: string, mode: CallMode) => {
          setStarting(true);
          setError('');
          const dial = () => current.runtime.start(id, mode);
          void (mode === 'video' ? current.camera.begin(dial) : dial())
            .catch(fail)
            .finally(() => setStarting(false));
        }
      : undefined;
  return (
    <Context.Provider value={{ start, active: active || starting }}>
      {current && view && active ? (
        <Stage key={view.id} client={current} view={view} fail={fail} />
      ) : null}
      {children}
      {error ? (
        <View
          className="absolute left-3 right-3 top-2 mx-auto max-w-lg rounded-xl"
          style={{ backgroundColor: theme.colors.background, zIndex: TOAST_LAYER_Z }}
        >
          <Notice message={error} />
        </View>
      ) : null}
    </Context.Provider>
  );
}

function useDuration(view: CallView) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (view.phase !== 'active') return;
    tick(Date.now());
    const interval = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [view.phase]);
  return view.phase === 'active' && view.answeredAt
    ? mediaTime((now - Date.parse(view.answeredAt)) / 1000)
    : undefined;
}

function Stage({ client, view, fail }: { client: Client; view: CallView; fail: () => void }) {
  const { runtime, media, chat, camera } = client;
  const { t } = useTranslation();
  const [small, minimise] = useState(false);
  const [corner, move] = useState<CallPipCorner>('top-right');
  const { width, height } = useWindowDimensions();
  const duration = useDuration(view);
  const { local, remote } = useSyncExternalStore(
    media.state.subscribe,
    media.state.getSnapshot,
    media.state.getSnapshot,
  );
  const { conversations } = useSyncExternalStore(
    chat.subscribe,
    chat.getSnapshot,
    chat.getSnapshot,
  );
  const row = conversations.find((c) => c.id === view.conversationId);
  const people = usePeople([...(row?.members ?? []), ...view.withAccountIds]);
  const other = view.withAccountIds[0] ?? '';
  const name = view.group
    ? row
      ? groupTitle(row, chat.accountId, people.name, t('allo.group.untitled'))
      : t('allo.group.untitled')
    : people.person(other)?.displayName || t('calls.someone');
  const avatar = view.group ? undefined : people.person(other)?.avatar;
  const incoming = !view.outgoing && view.phase === 'ringing';
  const toggle = (muted: boolean) => void runtime.service.setMuted(muted).catch(fail);
  const answer = useCallback(() => {
    const current = runtime.current();
    if (current?.id === view.id && !current.outgoing && current.phase === 'ringing') {
      const accept = () => runtime.answer();
      void (current.mode === 'video' ? camera.begin(accept) : accept()).catch(fail);
    }
  }, [runtime, view.id, camera, fail]);
  const end = useCallback(() => {
    const current = runtime.current();
    if (current?.id === view.id && (!incoming || current.phase === 'ringing'))
      void runtime.end().catch(fail);
  }, [runtime, view.id, incoming, fail]);
  const collapse = useCallback(() => minimise(true), []);
  const statusText = t(`calls.status.${view.phase}`);
  if (incoming)
    return (
      <CallStage title={name} onBack={end}>
        <IncomingCallScreen
          testID="allo-call-incoming"
          style={{ borderRadius: 0 }}
          name={name}
          mode={view.mode}
          avatar={avatar}
          poster={avatar}
          onAccept={answer}
          onDecline={end}
          answerMode="slide"
          labels={{
            accept: t('calls.control.accept'),
            decline: t('calls.control.decline'),
            slideToAnswer: t('profileUI.slide'),
            voice: t('calls.incoming.voice'),
            video: t('calls.incoming.video'),
          }}
        />
      </CallStage>
    );
  const hasVideo = (stream?: MediaStream | null) =>
    stream?.getVideoTracks().some((track) => track.readyState === 'live' && !track.muted);
  const video = view.mode === 'video';
  const peer = remote[0]?.stream;
  const participants = (view.participants ?? [])
    .filter((person) => person.instanceId !== runtime.context.instanceId)
    .map((person) => {
      const stream = remote.find((item) => item.id === person.instanceId)?.stream;
      const label = people.person(person.accountId)?.displayName || t('calls.someone');
      return {
        id: person.instanceId,
        name: label,
        avatar: people.person(person.accountId)?.avatar,
        video:
          stream && video && hasVideo(stream) ? (
            <CallVideo stream={stream} label={label} />
          ) : undefined,
      };
    });
  const grid =
    view.group && view.phase === 'active' && participants.length ? (
      <View className="flex-1 items-center justify-center">
        <GroupCallGrid
          participants={participants}
          maxTiles={height < 540 ? 2 : 6}
          width={Math.min(width - 32, Math.max(230, (height - 230) * 1.25), 880)}
          formatOverflow={(count) => t('calls.more', { count })}
        />
      </View>
    ) : undefined;
  // The shared call screen scrolls its identity on short stages. In a
  // landscape phone keep the active speaker and elapsed time visible together.
  const short = height < 420;
  const compactFace =
    short && (!video || !grid) ? (
      grid ? (
        <AvatarGroup
          items={participants.map((p) => ({ id: p.id, name: p.name, uri: p.avatar }))}
          size={36}
          max={4}
          showInitials
          accessibilityLabel={name}
        />
      ) : (
        <Avatar source={avatar} name={name} size={height < 350 ? 36 : 64} />
      )
    ) : undefined;
  const labels = {
    endCall: t('calls.control.end'),
    mute: t('calls.control.mute'),
    unmute: t('calls.control.unmute'),
    videoOn: t('calls.control.videoOn'),
    videoOff: t('calls.control.videoOff'),
  };
  return (
    <>
      {small ? (
        <View className="items-center px-2 py-1" pointerEvents="box-none">
          <CallMinimisedPill
            testID="allo-call-mini"
            style={{ alignSelf: 'center', maxWidth: '100%' }}
            name={name}
            duration={duration}
            statusText={duration ? undefined : statusText}
            mode={view.mode}
            muted={view.muted}
            onMutedChange={toggle}
            onExpand={() => minimise(false)}
            onEndCall={end}
            labels={{ ...labels, expand: t('profileUI.resume', { name }) }}
          />
        </View>
      ) : (
        <CallStage title={name} onBack={collapse}>
          <CallScreen
            testID="allo-call-active"
            style={{ borderRadius: 0 }}
            name={name}
            subtitle={short ? undefined : t(`calls.${view.mode}`)}
            avatar={avatar}
            mode={view.mode}
            status={view.phase}
            duration={duration}
            statusText={duration ? undefined : statusText}
            onMinimise={collapse}
            onOpenChat={() => {
              minimise(true);
              router.push(chatPath(view.conversationId));
            }}
            labels={{
              minimise: t('calls.minimise'),
              chat: t('tabs.chats'),
              movePip: () => t('calls.movePip'),
            }}
            remoteVideo={
              video ? (
                view.group ? (
                  grid
                ) : peer && hasVideo(peer) ? (
                  <CallVideo stream={peer} label={name} />
                ) : undefined
              ) : undefined
            }
            avatarSlot={compactFace ?? (!video ? grid : undefined)}
            localVideo={
              video && view.cameraOn && local && hasVideo(local) ? (
                <CallVideo stream={local} mirror label={t('calls.yourCamera')} />
              ) : undefined
            }
            localVideoCorner={corner}
            localVideoWidth={height < 460 ? 64 : 96}
            onMoveLocal={move}
            controls={{
              muted: view.muted,
              onMutedChange: toggle,
              videoOn: view.cameraOn,
              onVideoChange: (on) => camera.change(view.id, on),
              controls: video ? ['mute', 'video', 'end'] : ['mute', 'end'],
              onEndCall: end,
              labels,
            }}
          />
        </CallStage>
      )}
      {/* Keep one audio player per peer mounted across both layouts. The
          browser's playback permission action must remain above the stage. */}
      <View
        className="absolute left-2 right-2 top-20 items-center"
        style={{ zIndex: TOAST_LAYER_Z }}
        pointerEvents="box-none"
      >
        <CallAudio remote={remote} />
      </View>
    </>
  );
}
