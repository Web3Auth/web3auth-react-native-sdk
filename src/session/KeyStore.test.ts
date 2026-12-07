import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import KeyStore from "./KeyStore";

const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => ({ Platform: platform }));

const DEVICE_ONLY = 6;
const options = { keychainAccessible: DEVICE_ONLY };

const createSecureStore = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: DEVICE_ONLY,
    getItemAsync: vi.fn(async (key: string) => data.get(key) ?? null),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    }),
    deleteItemAsync: vi.fn(async (key: string) => {
      data.delete(key);
    }),
  };
};

describe("KeyStore with SecureStore", () => {
  beforeEach(() => {
    platform.OS = "ios";
  });

  it("passes the device-only option to every operation", async () => {
    const storage = createSecureStore();
    const keyStore = new KeyStore(storage);

    await keyStore.set("a", "1");
    await keyStore.get("a");
    await keyStore.remove("a");

    expect(storage.setItemAsync).toHaveBeenCalledWith("a", "1", options);
    expect(storage.getItemAsync).toHaveBeenCalledWith("a", options);
    expect(storage.deleteItemAsync).toHaveBeenCalledWith("a", options);
  });

  it("works on Android where the module has no device-only constant", async () => {
    platform.OS = "android";
    const storage = { ...createSecureStore({ legacy: "token" }), WHEN_UNLOCKED_THIS_DEVICE_ONLY: undefined };
    const keyStore = new KeyStore(storage);

    await keyStore.set("a", "1");
    expect(await keyStore.get("a")).toBe("1");
    expect(await keyStore.get("legacy")).toBe("token");
    await keyStore.remove("a");

    expect(storage.setItemAsync).toHaveBeenCalledTimes(1);
    expect(storage.setItemAsync).toHaveBeenCalledWith("a", "1", { keychainAccessible: undefined });
  });

  it("throws on iOS when the module has no device-only constant", () => {
    const storage = { ...createSecureStore(), WHEN_UNLOCKED_THIS_DEVICE_ONLY: undefined };
    expect(() => new KeyStore(storage)).toThrow("WHEN_UNLOCKED_THIS_DEVICE_ONLY");
  });

  it("rewrites a legacy entry once on first read", async () => {
    const storage = createSecureStore({ legacy: "token" });
    const keyStore = new KeyStore(storage);

    expect(await keyStore.get("legacy")).toBe("token");
    expect(await keyStore.get("legacy")).toBe("token");

    expect(storage.setItemAsync).toHaveBeenCalledTimes(1);
    expect(storage.setItemAsync).toHaveBeenCalledWith("legacy", "token", options);
  });

  it("does not rewrite a key that was written or removed in this process", async () => {
    const storage = createSecureStore({ written: "old", removed: "old" });
    const keyStore = new KeyStore(storage);

    await keyStore.set("written", "new");
    await keyStore.remove("removed");
    storage.setItemAsync.mockClear();

    await keyStore.get("written");
    await keyStore.get("removed");

    expect(storage.setItemAsync).not.toHaveBeenCalled();
  });

  it("does not write when the entry is absent", async () => {
    const storage = createSecureStore();
    await new KeyStore(storage).get("missing");
    expect(storage.setItemAsync).not.toHaveBeenCalled();
  });

  it("returns the value and retries later when the rewrite fails", async () => {
    const storage = createSecureStore({ legacy: "token" });
    storage.setItemAsync.mockRejectedValueOnce(new Error("keychain busy"));
    const keyStore = new KeyStore(storage);

    expect(await keyStore.get("legacy")).toBe("token");
    expect(await keyStore.get("legacy")).toBe("token");

    expect(storage.setItemAsync).toHaveBeenCalledTimes(2);
  });
});

describe("KeyStore with EncryptedStorage", () => {
  it("uses the encrypted storage methods unchanged", async () => {
    const storage = {
      getItem: vi.fn().mockResolvedValue("v"),
      setItem: vi.fn().mockResolvedValue(undefined),
      removeItem: vi.fn().mockResolvedValue(undefined),
    };
    const keyStore = new KeyStore(storage as never);

    expect(await keyStore.get("k")).toBe("v");
    await keyStore.set("k", "v");
    await keyStore.remove("k");

    expect(storage.setItem).toHaveBeenCalledWith("k", "v");
    expect(storage.removeItem).toHaveBeenCalledWith("k");
  });
});
