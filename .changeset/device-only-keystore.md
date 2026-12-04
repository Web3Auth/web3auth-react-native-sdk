---
"@web3auth/react-native-sdk": patch
---

Store Expo SecureStore entries with `WHEN_UNLOCKED_THIS_DEVICE_ONLY` so sessions do not move to another device through an iOS backup restore. Entries saved by older versions are rewritten with this option on first read. The `storage` module passed to `Web3Auth` must expose `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (the `expo-secure-store` module does). Users who restore a backup on a new device must log in again.
