import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { BackHandler, Platform, View, useWindowDimensions } from 'react-native';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useTheme } from '@oxy.so/bloom/theme';
import {
  CallMinimisedPill,
  CallScreen,
  GroupCallGrid,
  IncomingCallScreen,
  type CallMode,
  type CallPipCorner,
} from '@oxy.so/bloom/call-ui';
import type { AlloChat } from '@/lib/chat/chat';
import { CallRuntime } from '@/lib/calls/runtime';
import type { CallView } from '@/lib/calls/service';
import { createCallMedia, type WebRtcCallMedia } from '@/lib/calls/webrtc';
import { mediaTime } from '@/lib/files/media';
import { usePeople } from '@/lib/people/usePeople';
import { chatPath } from '@/lib/links';
import { Notice } from '../State';
import { CallAudio } from './CallAudio';
import { CallVideo } from './CallVideo';

type Client = { chat: AlloChat; runtime: CallRuntime; media: WebRtcCallMedia };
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
  useEffect(() => {
    if (!chat) return;
    const media = createCallMedia();
    const runtime = new CallRuntime(chat, media);
    setClient({ chat, runtime, media });
    return () => runtime.stop();
  }, [chat]);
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
  const fail = useCallback(
    (error?: unknown) =>
      setError(
        error instanceof Error && error.message === 'call_in_another_tab'
          ? 'calls.otherTab'
          : 'calls.failed',
      ),
    [],
  );
  const start =
    runtime && !active && !starting
      ? (id: string, mode: CallMode) => {
          setStarting(true);
          setError('');
          void runtime
            .start(id, mode)
            .catch(fail)
            .finally(() => setStarting(false));
        }
      : undefined;
  return (
    <Context.Provider value={{ start, active: active || starting }}>
      {children}
      {current && view && active ? (
        <Stage key={view.id} client={current} view={view} fail={fail} />
      ) : null}
      {error ? (
        <View
          className="absolute left-3 right-3 top-2 z-50 mx-auto max-w-lg rounded-xl"
          style={{ backgroundColor: theme.colors.background }}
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
  const { runtime, media, chat } = client;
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
    ? row?.name || t('allo.group.untitled')
    : people.name(other) || t('calls.someone');
  const avatar = view.group ? undefined : people.person(other)?.avatar;
  const incoming = !view.outgoing && view.phase === 'ringing';
  const toggle = (muted: boolean) => void runtime.service.setMuted(muted).catch(fail);
  const end = () => void runtime.end().catch(fail);
  const statusText = t('calls.status.' + view.phase);
  useEffect(() => {
    if (small || Platform.OS !== 'android') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!incoming) minimise(true);
      return true;
    });
    return () => back.remove();
  }, [incoming, small]);
  if (incoming)
    return (
      <View className="absolute inset-0 z-40" accessibilityViewIsModal>
        <IncomingCallScreen
          name={name}
          mode={view.mode}
          avatar={avatar}
          onAccept={() => void runtime.answer().catch(fail)}
          onDecline={end}
          answerMode="buttons"
          labels={{
            accept: t('calls.control.accept'),
            decline: t('calls.control.decline'),
            voice: t('calls.incoming.voice'),
            video: t('calls.incoming.video'),
          }}
        />
      </View>
    );
  const hasVideo = (stream?: MediaStream | null) =>
    stream?.getVideoTracks().some((track) => track.readyState === 'live' && !track.muted);
  const video = view.mode === 'video';
  const peer = remote[0]?.stream;
  const participants = (view.participants ?? [])
    .filter((person) => person.instanceId !== runtime.context.instanceId)
    .map((person) => {
      const stream = remote.find((item) => item.id === person.instanceId)?.stream;
      const label = people.name(person.accountId);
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
        <View className="absolute left-2 right-2 top-2 z-40 items-center">
          <CallMinimisedPill
            name={name}
            duration={duration}
            statusText={duration ? undefined : statusText}
            mode={view.mode}
            muted={view.muted}
            onMutedChange={toggle}
            onExpand={() => minimise(false)}
            onEndCall={end}
            labels={{ ...labels, expand: t('calls.expand') }}
          />
        </View>
      ) : (
        <View className="absolute inset-0 z-40" accessibilityViewIsModal>
          <CallScreen
            name={name}
            avatar={avatar}
            mode={view.mode}
            status={view.phase}
            duration={duration}
            statusText={duration ? undefined : statusText}
            onMinimise={() => minimise(true)}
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
            avatarSlot={!video ? grid : undefined}
            localVideo={
              video && view.cameraOn && local && hasVideo(local) ? (
                <CallVideo stream={local} mirror label={t('calls.yourCamera')} />
              ) : undefined
            }
            localVideoCorner={corner}
            onMoveLocal={move}
            controls={{
              muted: view.muted,
              onMutedChange: toggle,
              videoOn: view.cameraOn,
              onVideoChange: (on) => void runtime.service.setCameraEnabled(on).catch(fail),
              controls: video ? ['mute', 'video', 'end'] : ['mute', 'end'],
              onEndCall: end,
              labels,
            }}
          />
        </View>
      )}
      <View className="absolute left-2 right-2 top-20 z-50 items-center" pointerEvents="box-none">
        <CallAudio remote={remote} />
      </View>
    </>
  );
}
