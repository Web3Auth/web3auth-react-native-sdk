import type { IStorageAdapter } from "@toruslabs/session-manager";

import KeyStore from "./KeyStore";

// Expo SecureStore only allows [A-Za-z0-9._-] in keys; AuthSessionManager
// builds keys like "auth_store:session_id", so sanitize the ":" separator.
export const sanitizeKey = (key: string) => key.replace(/[^A-Za-z0-9._-]/g, "_");

export default class KeyStoreAdapter implements IStorageAdapter {
  private readonly pendingWrites = new Set<Promise<void>>();

  private readonly pendingRemovals = new Set<Promise<void>>();

  constructor(
    private keyStore: KeyStore,
    private storageKeyPrefix: string
  ) {
    if (!storageKeyPrefix) throw new Error("storageKeyPrefix is required");
  }

  async get(key: string): Promise<string | null> {
    return (await this.keyStore.get(this.getStorageKey(key))) ?? null;
  }

  set(key: string, value: string): Promise<void> {
    const write: Promise<void> = this.keyStore.set(this.getStorageKey(key), value).finally(() => this.pendingWrites.delete(write));
    this.pendingWrites.add(write);
    return write;
  }

  // The auth manager's Promise.all can reject before its sibling writes finish.
  async drainWrites(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled(this.pendingWrites);
    }
  }

  remove(key: string): Promise<void> {
    const removal: Promise<void> = this.removeNativeKey(this.getStorageKey(key)).finally(() => this.pendingRemovals.delete(removal));
    this.pendingRemovals.add(removal);
    return removal;
  }

  // The auth manager's Promise.all can reject before its other deletes finish.
  async drainRemovals(): Promise<void> {
    while (this.pendingRemovals.size > 0) {
      await Promise.allSettled(this.pendingRemovals);
    }
  }

  private async removeNativeKey(key: string): Promise<void> {
    try {
      await this.keyStore.remove(key);
    } catch (error) {
      // iOS EncryptedStorage uses the same error message for absent and inaccessible
      // items. Only a successful read that confirms absence lets us ignore it.
      try {
        if ((await this.keyStore.get(key)) == null) return;
      } catch {
        // An unreadable key is not proof of deletion.
      }
      throw error;
    }
  }

  private getStorageKey(key: string): string {
    // Prefix before sanitizing so every native alias is scoped and the final
    // key remains valid for both Expo SecureStore and EncryptedStorage.
    return sanitizeKey(`${this.storageKeyPrefix}:${key}`);
  }
}
