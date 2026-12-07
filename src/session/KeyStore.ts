import { Platform } from "react-native";

import { log } from "../base/loglevel";
import { EncryptedStorage } from "../types/IEncryptedStorage";
import { KeychainAccessibilityConstant, SecureStore } from "../types/IExpoSecureStore";

export default class KeyStore {
  storage: SecureStore | EncryptedStorage;

  // Keys already written (or confirmed rewritten) with the device-only option in this process.
  private readonly deviceOnlyKeys = new Set<string>();

  constructor(storage: SecureStore | EncryptedStorage) {
    this.storage = storage;
    // The constant is an iOS Keychain option. expo-secure-store does not define it on Android.
    if (Platform.OS === "ios" && this.isSecureStore(storage) && this.keychainAccessible === undefined) {
      throw new Error("The SecureStore module must expose WHEN_UNLOCKED_THIS_DEVICE_ONLY. Pass the expo-secure-store module as storage.");
    }
  }

  private get keychainAccessible(): KeychainAccessibilityConstant | undefined {
    return (this.storage as SecureStore).WHEN_UNLOCKED_THIS_DEVICE_ONLY;
  }

  private get secureStoreOptions() {
    return { keychainAccessible: this.keychainAccessible };
  }

  async get(key: string) {
    if (this.isSecureStore(this.storage)) {
      const value = await this.storage.getItemAsync(key, this.secureStoreOptions);
      if (value != null) await this.migrateToDeviceOnly(this.storage, key, value);
      return value;
    }
    return (this.storage as EncryptedStorage).getItem(key);
  }

  async set(key: string, value: string) {
    if (this.isSecureStore(this.storage)) {
      this.deviceOnlyKeys.add(key);
      return this.storage.setItemAsync(key, value, this.secureStoreOptions);
    }
    return (this.storage as EncryptedStorage).setItem(key, value);
  }

  async remove(key: string) {
    if (this.isSecureStore(this.storage)) {
      this.deviceOnlyKeys.add(key);
      return this.storage.deleteItemAsync(key, this.secureStoreOptions);
    }
    return (this.storage as EncryptedStorage).removeItem(key);
  }

  private isSecureStore(storage: SecureStore | EncryptedStorage): storage is SecureStore {
    return "getItemAsync" in storage;
  }

  // Entries saved by older SDK versions keep the migratable default until they are rewritten.
  // Rewrite each one once per process. Skip it if a newer write or delete already touched the key.
  private async migrateToDeviceOnly(storage: SecureStore, key: string, value: string) {
    // Nothing to migrate on Android: there is no device-only option there.
    if (this.keychainAccessible === undefined || this.deviceOnlyKeys.has(key)) return;
    this.deviceOnlyKeys.add(key);
    try {
      await storage.setItemAsync(key, value, this.secureStoreOptions);
    } catch (error) {
      // The value was read correctly. Do not fail the read. Retry on the next read.
      this.deviceOnlyKeys.delete(key);
      log.error("Failed to migrate a stored entry to device-only accessibility", error);
    }
  }
}
