// Push to dealers' phones through Expo's push service.
//
// The dealer app registers an Expo push token (POST /api/v1/dealer/push-token)
// and Expo relays to FCM / APNs, so the phone shows the notification even when
// the app is closed. No server credentials are needed here; Android delivery
// does need the FCM key uploaded to the Expo project (eas credentials).
import { pgClient } from "./db.js";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

export type PushTarget =
  | { type: "all" }
  | { type: "dealer"; id: string }
  | { type: "zone"; id: string }
  | { type: "route"; id: string };

export function isExpoPushToken(t: unknown): t is string {
  return typeof t === "string" && /^Expo(nent)?PushToken\[.+\]$/.test(t);
}

/** Expo push tokens of the dealers a notification is addressed to. */
async function tokensFor(target: PushTarget): Promise<string[]> {
  let rows: any[];
  if (target.type === "dealer") {
    rows = await pgClient`
      SELECT expo_push_token AS t FROM dealers
       WHERE id = ${target.id}::uuid AND expo_push_token IS NOT NULL`;
  } else if (target.type === "zone") {
    rows = await pgClient`
      SELECT expo_push_token AS t FROM dealers
       WHERE zone_id = ${target.id}::uuid AND expo_push_token IS NOT NULL
         AND active = true AND deleted_at IS NULL`;
  } else if (target.type === "route") {
    // Primary route or any route the dealer is on (dealer_routes).
    rows = await pgClient`
      SELECT DISTINCT d.expo_push_token AS t FROM dealers d
       WHERE d.expo_push_token IS NOT NULL AND d.active = true AND d.deleted_at IS NULL
         AND (d.route_id = ${target.id}::uuid
              OR EXISTS (SELECT 1 FROM dealer_routes dr
                          WHERE dr.dealer_id = d.id AND dr.route_id = ${target.id}::uuid))`;
  } else {
    rows = await pgClient`
      SELECT expo_push_token AS t FROM dealers
       WHERE expo_push_token IS NOT NULL AND active = true AND deleted_at IS NULL`;
  }
  return Array.from(new Set(rows.map(r => r.t as string).filter(isExpoPushToken)));
}

/**
 * Send one notification to every targeted phone. Returns how many tickets Expo
 * accepted. Tokens Expo reports as DeviceNotRegistered are cleared.
 */
export async function sendDealerPush(
  target: PushTarget,
  msg: { title: string; body: string; data?: Record<string, string> },
): Promise<{ tokens: number; accepted: number }> {
  const tokens = await tokensFor(target);
  let accepted = 0;
  // Expo takes at most 100 messages per request.
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    const res = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(chunk.map(to => ({
        to,
        title: msg.title,
        body: msg.body,
        data: msg.data ?? {},
        sound: "default",
        priority: "high",
        channelId: "default",
      }))),
    });
    if (!res.ok) throw new Error(`Expo push ${res.status}: ${await res.text()}`);
    const json: any = await res.json();
    const tickets: any[] = Array.isArray(json?.data) ? json.data : [];
    const dead: string[] = [];
    tickets.forEach((t, idx) => {
      if (t?.status === "ok") accepted++;
      else if (t?.details?.error === "DeviceNotRegistered" && chunk[idx]) dead.push(chunk[idx]!);
    });
    if (dead.length) {
      await pgClient`UPDATE dealers SET expo_push_token = NULL WHERE expo_push_token = ANY(${dead}::text[])`;
    }
  }
  return { tokens: tokens.length, accepted };
}
