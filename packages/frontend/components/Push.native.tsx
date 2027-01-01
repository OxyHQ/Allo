import { useEffect } from 'react';
import { router } from 'expo-router';
import * as Notifications from 'expo-notifications';
import { notificationLink } from '@/lib/links';
import { useChats } from './Session';

export function Push() {
  const { chat, state } = useChats();
  useEffect(() => {
    if (!chat || state.phase !== 'ready') return;
    let current = true;
    function navigate(response: Notifications.NotificationResponse | null) {
      if (!response || !current) return;
      const path = notificationLink(response.notification.request.content.data ?? {});
      Notifications.clearLastNotificationResponse();
      if (path) router.push(path);
    }
    const listener = Notifications.addNotificationResponseReceivedListener(navigate);
    navigate(Notifications.getLastNotificationResponse());
    const register = (token: Notifications.DevicePushToken) => {
      if (current && token.type === 'android' && typeof token.data === 'string') {
        void chat
          .push(token.data)
          .catch(() => console.warn('Allo could not register notifications'));
      }
    };
    const changed = Notifications.addPushTokenListener(register);
    async function setup() {
      await Notifications.setNotificationChannelAsync('default', {
        name: 'Allo',
        importance: Notifications.AndroidImportance.HIGH,
      });
      const access = await Notifications.getPermissionsAsync();
      const status =
        current && !access.granted && access.canAskAgain
          ? await Notifications.requestPermissionsAsync()
          : access;
      if (current && status.granted) register(await Notifications.getDevicePushTokenAsync());
    }
    void setup().catch(() => console.warn('Allo notifications are unavailable'));
    return () => {
      current = false;
      listener.remove();
      changed.remove();
    };
  }, [chat, state.phase]);
  return null;
}
