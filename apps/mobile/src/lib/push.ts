// Push notifications for the dealer app.
//
// The phone registers an Expo push token with the API after login
// (POST /api/v1/dealer/push-token). Notifications the union sends from
// System → Dealer Notifications then arrive as normal phone notifications
// when the app is in the background or closed. While the app is open the
// system banner is suppressed and NotificationPopup shows it in-app instead,
// so the dealer never sees it twice.
import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import * as Device from "expo-device";
import { api } from "./api";
import appConfig from "../../app.json";

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: false,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

let registeredToken: string | null = null;

/** Ask permission, get this phone's Expo push token and tell the API. */
export async function registerForPush(): Promise<string | null> {
  try {
    if (!Device.isDevice) return null; // emulators cannot receive push

    if (Platform.OS === "android") {
      // Must match channelId in apps/api/src/lib/expo-push.ts.
      await Notifications.setNotificationChannelAsync("default", {
        name: "Union notifications",
        importance: Notifications.AndroidImportance.HIGH,
        sound: "default",
        vibrationPattern: [0, 250, 250, 250],
      });
    }

    const current = await Notifications.getPermissionsAsync();
    let granted = current.granted;
    if (!granted && current.canAskAgain) {
      granted = (await Notifications.requestPermissionsAsync()).granted;
    }
    if (!granted) return null;

    const projectId = (appConfig as any).expo?.extra?.eas?.projectId as string | undefined;
    const { data: token } = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    if (token && token !== registeredToken) {
      await api.post("/api/v1/dealer/push-token", { token });
      registeredToken = token;
    }
    return token ?? null;
  } catch (e) {
    // Push is a convenience: never block the app on it.
    console.warn("[push] registration failed", e);
    return null;
  }
}

/** Detach this phone from the dealer on logout, so the next account's
 *  notifications don't arrive for the previous one. */
export async function unregisterPush(): Promise<void> {
  if (!registeredToken) return;
  registeredToken = null;
  try {
    await api.post("/api/v1/dealer/push-token", { token: null });
  } catch {
    // Session may already be gone; the next login re-points the token anyway.
  }
}
