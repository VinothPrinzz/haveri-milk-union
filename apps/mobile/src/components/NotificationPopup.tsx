import React, { useEffect, useState } from "react";
import { AppState, Modal, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import * as Notifications from "expo-notifications";
import { useQueryClient } from "@tanstack/react-query";
import { colors, fonts, shadows } from "../lib/theme";
import { registerForPush } from "../lib/push";
import {
  notificationsKey,
  useMarkNotificationRead,
  useNotifications,
} from "../hooks/useNotifications";

/**
 * NotificationPopup — shows a union notification as a pop-up the moment it
 * arrives, instead of waiting for the dealer to open the bell.
 *
 *  • App open: a push that arrives refreshes the list at once; without push
 *    the list is also polled every 60 s. The newest unread notification pops
 *    up; "OK" marks it read, "View all" opens the Notifications screen.
 *  • App in background / closed: the phone shows it as a normal system
 *    notification (see lib/push.ts). Tapping it opens the Notifications
 *    screen.
 *
 * Mounted once, only while logged in.
 */
export default function NotificationPopup({ onOpenAll }: { onOpenAll: () => void }) {
  const qc = useQueryClient();
  const { data } = useNotifications({ poll: true });
  const markRead = useMarkNotificationRead();
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  // Register this phone for push once per login, and react to pushes.
  useEffect(() => {
    void registerForPush();
    const received = Notifications.addNotificationReceivedListener(() => {
      qc.invalidateQueries({ queryKey: notificationsKey });
    });
    const tapped = Notifications.addNotificationResponseReceivedListener(() => {
      qc.invalidateQueries({ queryKey: notificationsKey });
      onOpenAll();
    });
    // Opened from a notification while the app was closed.
    Notifications.getLastNotificationResponseAsync()
      .then((r) => { if (r) onOpenAll(); })
      .catch(() => {});
    // Back to the foreground: refresh so anything sent meanwhile pops up.
    const appState = AppState.addEventListener("change", (s) => {
      if (s === "active") qc.invalidateQueries({ queryKey: notificationsKey });
    });
    return () => {
      received.remove();
      tapped.remove();
      appState.remove();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const current = (data ?? []).find((n) => n.unread && !dismissed.has(n.id));
  if (!current) return null;

  const close = (openAll: boolean) => {
    setDismissed((s) => new Set(s).add(current.id));
    markRead.mutate(current.id);
    if (openAll) onOpenAll();
  };

  return (
    <Modal transparent animationType="fade" visible onRequestClose={() => close(false)}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.kicker}>🔔 Notification from the Union</Text>
          <Text style={styles.title}>{current.title}</Text>
          <Text style={styles.message}>{current.message}</Text>
          <View style={styles.actions}>
            <TouchableOpacity style={[styles.btn, styles.btnGhost]} onPress={() => close(true)} activeOpacity={0.8}>
              <Text style={[styles.btnText, styles.btnGhostText]}>View all</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btn} onPress={() => close(false)} activeOpacity={0.8}>
              <Text style={styles.btnText}>OK</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(13,27,42,0.45)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  card: {
    width: "100%",
    maxWidth: 420,
    backgroundColor: colors.card,
    borderRadius: 16,
    padding: 20,
    ...shadows.md,
  },
  kicker: {
    fontFamily: fonts.semibold,
    fontSize: 12,
    color: colors.primary,
    marginBottom: 8,
  },
  title: {
    fontFamily: fonts.bold,
    fontSize: 17,
    color: colors.foreground,
    marginBottom: 6,
  },
  message: {
    fontFamily: fonts.regular,
    fontSize: 14,
    lineHeight: 20,
    color: colors.ink2,
  },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: 10, marginTop: 18 },
  btn: {
    backgroundColor: colors.primary,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 18,
  },
  btnText: { fontFamily: fonts.semibold, fontSize: 14, color: "#fff" },
  btnGhost: { backgroundColor: "transparent", borderWidth: 1, borderColor: colors.ink5 },
  btnGhostText: { color: colors.ink2 },
});
