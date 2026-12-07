-- ════════════════════════════════════════════════════════════════════
-- Haveri Milk Union — Expo push token on the dealer
-- 0090_dealer_push_token.sql
--
-- Why:
--   Dealer notifications sent from System → Dealer Notifications were only
--   logged; the app showed them when the dealer opened the bell. The app now
--   registers for push and the API sends through Expo's push service, so the
--   phone pops the notification like any other app.
--
-- What:
--   dealers.expo_push_token  text NULL  — the device's ExponentPushToken[...]
--   (dealers.fcm_token stays for the worker's raw-FCM path; not reused, the
--   two token kinds are not interchangeable.)
-- ════════════════════════════════════════════════════════════════════

ALTER TABLE dealers ADD COLUMN IF NOT EXISTS expo_push_token text;
