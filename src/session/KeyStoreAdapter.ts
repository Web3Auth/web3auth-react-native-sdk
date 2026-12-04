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
    return this.track(this.pendingWrites, this.keyStore.set(this.getStorageKey(key), value));
  }

  // The auth manager's Promise.all can reject before its sibling writes finish.
  drainWrites(): Promise<void> {
    return this.drain(this.pendingWrites);
  }

  remove(key: string): Promise<void> {
    return this.track(this.pendingRemovals, this.removeNativeKey(this.getStorageKey(key)));
  }

  // The auth manager's Promise.all can reject before its other deletes finish.
  drainRemovals(): Promise<void> {
    return this.drain(this.pendingRemovals);
  }

  private track(pending: Set<Promise<void>>, operation: Promise<void>): Promise<void> {
    const tracked: Promise<void> = operation.finally(() => pending.delete(tracked));
    pending.add(tracked);
    return tracked;
  }

  private async drain(pending: Set<Promise<void>>): Promise<void> {
    while (pending.size > 0) {
      await Promise.allSettled(pending);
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
