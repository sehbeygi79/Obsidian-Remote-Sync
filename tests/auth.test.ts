import { describe, it, expect, vi } from "vitest";
import {
  migrateCredentials,
  validateConfiguration,
} from "../src/auth/RemoteConfiguration";
import { CredentialStore } from "../src/auth/CredentialStore";
import {
  decrypt,
  decryptConfiguration,
  encrypt,
  parseEnvelope,
  validateCredentials,
  DRIVE_SCOPE,
  type Credentials,
  type Envelope,
} from "../src/auth/CredentialEncryption";
import {
  migrateLegacyGitCredentials,
  parseLegacyGitCredentials,
} from "../src/git/credentials";
import { OAuthManager, exchangeCode } from "../src/auth/OAuthManager";
import { EncryptedConfig } from "../src/auth/EncryptedConfig";
import { bytes } from "./helpers";
import type { HttpRequest } from "../src/drive/Http";
const pass = "a long unique passphrase";
const c: Credentials = {
  version: 1,
  clientType: "desktop",
  clientId: "desktop.apps.googleusercontent.com",
  clientSecret: "client-secret",
  refreshToken: "refresh-secret",
  scopes: [DRIVE_SCOPE],
  accountId: "account",
  accountEmail: "a@example.test",
  folderId: "folder",
  folderName: "Materials",
};
const response = (data: unknown, status = 200) => ({
  status,
  headers: {},
  text: JSON.stringify(data),
  data: bytes(""),
});
describe("encrypted credentials and transfer", () => {
  it("roundtrips desktop bundle through mobile-compatible Web Crypto", async () => {
    const { envelope } = await encrypt(c, pass);
    expect((await decrypt(envelope, pass)).credentials).toEqual(c);
    expect(JSON.stringify(envelope)).not.toContain("refresh-secret");
  });
  it("rejects wrong passphrase", async () => {
    const { envelope } = await encrypt(c, pass);
    await expect(decrypt(envelope, "wrong")).rejects.toThrow(
      "Wrong passphrase",
    );
  });
  it("rejects tampered ciphertext", async () => {
    const { envelope } = await encrypt(c, pass);
    envelope.ciphertext =
      (envelope.ciphertext[0] === "A" ? "B" : "A") +
      envelope.ciphertext.slice(1);
    await expect(decrypt(envelope, pass)).rejects.toThrow();
  });
  it("uses independent salt and nonce", async () => {
    const a = await encrypt(c, pass),
      b = await encrypt(c, pass);
    expect(a.envelope.salt).not.toBe(b.envelope.salt);
    expect(a.envelope.iv).not.toBe(b.envelope.iv);
  });
  it.each(["version", "purpose", "iterations", "cipher", "kdf"])(
    "rejects unsupported %s",
    async (key) => {
      const { envelope } = await encrypt(c, pass);
      expect(() =>
        parseEnvelope(JSON.stringify({ ...envelope, [key]: "invalid" })),
      ).toThrow();
    },
  );
  it("validates payload and rejects Android-client substitution", () => {
    expect(() =>
      validateCredentials({ ...c, clientType: "android" }),
    ).toThrow();
    expect(() =>
      validateCredentials({ ...c, scopes: ["drive.file"] }),
    ).toThrow();
    expect(() => validateCredentials({ ...c, refreshToken: "" })).toThrow();
  });
  it("rejects oversized or malformed encrypted input", () => {
    expect(() => parseEnvelope("x".repeat(100001))).toThrow();
    expect(() => parseEnvelope("{}")).toThrow();
  });
  it("stores encrypted values only and supports lock/unlock", async () => {
    let disk: Envelope | null = null;
    const store = new CredentialStore(null, async (e) => {
      disk = e;
    });
    await store.install({ ...c }, pass);
    expect(store.unlocked).toBe(true);
    expect(JSON.stringify(disk)).not.toContain(c.refreshToken);
    store.lock();
    expect(() => store.credentials).toThrow("locked");
    await store.unlock(pass);
    expect(store.credentials).toEqual(c);
  });
  it("validates imported token before persisting and rejects invalid grant", async () => {
    const { envelope } = await encrypt(c, pass),
      save = vi.fn(),
      s = new CredentialStore(null, save);
    await expect(
      s.import(JSON.stringify(envelope), pass, async () => {
        throw new Error("invalid token");
      }),
    ).rejects.toThrow("invalid token");
    expect(save).not.toHaveBeenCalled();
  });
  it("imports same issuing client configuration and no baseline/history", async () => {
    const source = await encrypt(c, pass),
      save = vi.fn(),
      s = new CredentialStore(null, save),
      validate = vi.fn(async () => {});
    await s.import(JSON.stringify(source.envelope), pass, validate);
    expect(validate).toHaveBeenCalledOnce();
    expect(s.credentials.clientId).toBe(c.clientId);
    expect(Object.keys(s.credentials)).not.toContain("baselines");
  });
  it("does not replace credentials when persistent write fails", async () => {
    const source = await encrypt(migrateCredentials(c), pass),
      s = new CredentialStore(source.envelope, async () => {
        throw new Error("disk");
      });
    await s.unlock(pass);
    await expect(
      s.changePassphrase(pass, "new long passphrase"),
    ).rejects.toThrow("disk");
    expect(s.envelope).toEqual(source.envelope);
  });
  it("changes passphrase only after verifying current passphrase", async () => {
    const s = new CredentialStore(null, async () => {});
    await s.install({ ...c }, pass);
    await expect(
      s.changePassphrase("bad", "new long passphrase"),
    ).rejects.toThrow();
    await s.changePassphrase(pass, "new long passphrase");
    await expect(decrypt(s.envelope!, pass)).rejects.toThrow();
    expect(
      (await decrypt(s.envelope!, "new long passphrase")).credentials,
    ).toEqual(c);
  });
  it("encrypts per-remote Git tokens in the credential bundle and excludes them from exports", async () => {
    let disk: Envelope | null = null;
    const store = new CredentialStore(null, async (envelope) => {
      disk = envelope;
    });
    await store.install({ ...c }, pass);
    const auth = { username: "octocat", token: "github-secret-token" };
    await store.saveGitCredential("origin", auth);
    expect(store.gitCredential("origin")).toEqual(auth);
    expect(store.gitCredentialRemotes()).toEqual(["origin"]);
    expect(JSON.stringify(disk)).not.toContain(auth.token);
    expect(JSON.stringify(disk)).not.toContain(auth.username);
    const exported = await store.export(store.remotes[0]!.id);
    expect(
      (await decryptConfiguration(exported, pass)).configuration,
    ).toMatchObject({ gitCredentials: [] });
    store.lock();
    expect(store.gitCredentialRemotes()).toEqual([]);
    expect(() => store.gitCredential("origin")).toThrow("Credentials locked");
    await store.unlock(pass);
    expect(store.gitCredential("origin")).toEqual(auth);
    await store.changePassphrase(pass, "another long passphrase");
    expect(
      (await decryptConfiguration(store.envelope!, "another long passphrase"))
        .configuration.gitCredentials,
    ).toEqual([{ remote: "origin", ...auth }]);
    await store.forgetGitCredential("origin");
    expect(store.gitCredential("origin")).toBeNull();
  });
  it("initializes a Git-only bundle and migrates legacy credentials once", async () => {
    let disk: Envelope | null = null;
    const store = new CredentialStore(null, async (envelope) => {
      disk = envelope;
    });
    await store.initialize(pass);
    expect(store.unlocked).toBe(true);
    expect(store.accounts).toEqual([]);
    const file = "private/git-credentials.json";
    const files = new Map<string, string>([
      [
        file,
        JSON.stringify({
          version: 1,
          remotes: [
            {
              remote: "origin",
              username: "octo",
              token: "legacy-secret",
            },
          ],
        }),
      ],
    ]);
    const adapter = {
      exists: async (path: string) => files.has(path),
      read: async (path: string) => files.get(path)!,
      remove: async (path: string) => {
        files.delete(path);
      },
    };
    const bridge = {
      load: async (remote: string) => store.gitCredential(remote),
      save: (remote: string, auth: { username: string; token: string }) =>
        store.saveGitCredential(remote, auth),
    };
    await migrateLegacyGitCredentials(adapter, file, bridge);
    expect(files.has(file)).toBe(false);
    expect(store.gitCredential("origin")).toEqual({
      username: "octo",
      token: "legacy-secret",
    });
    expect(JSON.stringify(disk)).not.toContain("legacy-secret");
    files.set(
      file,
      JSON.stringify({
        version: 1,
        remotes: [{ remote: "origin", username: "new", token: "new-secret" }],
      }),
    );
    await migrateLegacyGitCredentials(adapter, file, bridge);
    expect(files.has(file)).toBe(false);
    expect(store.gitCredential("origin")).toEqual({
      username: "octo",
      token: "legacy-secret",
    });
    expect(() => parseLegacyGitCredentials("{}")).toThrow(
      "Stored Git credentials could not be read.",
    );
    expect(
      validateConfiguration({
        version: 2,
        accounts: [],
        remotes: [],
        activeRemoteId: "",
        activeAccountId: "",
      }).gitCredentials,
    ).toEqual([]);
  });
  it("disconnect removes encrypted state and memory", async () => {
    const save = vi.fn(),
      s = new CredentialStore(null, save);
    await s.install({ ...c }, pass);
    await s.disconnect();
    expect(save).toHaveBeenLastCalledWith(null);
    expect(s.unlocked).toBe(false);
  });
  it("persistent encrypted config overwrites both old-passphrase slots", async () => {
    const data = new Map<string, string>();
    const cfg = new EncryptedConfig(
      {
        read: async (p) => data.get(p)!,
        write: async (p, v) => {
          data.set(p, v);
        },
        exists: async (p) => data.has(p),
      },
      "c",
    );
    const old = await encrypt(c, pass),
      next = await encrypt(c, "different long pass");
    await cfg.save(old.envelope);
    await cfg.save(next.envelope);
    expect(
      [...data.values()].some((v) => v.includes(old.envelope.ciphertext)),
    ).toBe(false);
    expect(await cfg.load()).toEqual(next.envelope);
  });
});
describe("OAuth requests", () => {
  it("refreshes with the original Desktop client on Android without redirect", async () => {
    const http = vi.fn(async (_request: HttpRequest) =>
      response({
        access_token: "access-secret",
        expires_in: 3600,
        scope: DRIVE_SCOPE,
      }),
    );
    const m = new OAuthManager(
      http,
      () => ({ ...c }),
      async () => {},
    );
    expect(await m.token()).toBe("access-secret");
    const body = new URLSearchParams(http.mock.calls[0]![0]!.body as string);
    expect(body.get("client_id")).toBe(c.clientId);
    expect(body.get("client_secret")).toBe(c.clientSecret);
    expect(body.has("redirect_uri")).toBe(false);
    await m.token();
    expect(http).toHaveBeenCalledOnce();
    m.lock();
    await m.token();
    expect(http).toHaveBeenCalledTimes(2);
  });
  it("rejects expired/revoked refresh token with sanitized message", async () => {
    const m = new OAuthManager(
      async () =>
        response(
          { error: "invalid_grant", refresh_token: c.refreshToken },
          400,
        ),
      () => ({ ...c }),
      async () => {},
    );
    await expect(m.token()).rejects.toThrow("expired");
    await expect(m.token()).rejects.not.toThrow(c.refreshToken);
  });
  it("rejects permissions removed from refresh response", async () => {
    const m = new OAuthManager(
      async () =>
        response({
          access_token: "token",
          expires_in: 3600,
          scope: "drive.file",
        }),
      () => ({ ...c }),
      async () => {},
    );
    await expect(m.token()).rejects.toThrow("permission");
  });
  it("persists refresh-token rotation encrypted through callback", async () => {
    const clear = { ...c },
      save = vi.fn(async () => {}),
      m = new OAuthManager(
        async () =>
          response({
            access_token: "token",
            expires_in: 3600,
            refresh_token: "rotated",
          }),
        () => clear,
        save,
      );
    await m.token();
    expect(clear.refreshToken).toBe("rotated");
    expect(save).toHaveBeenCalledOnce();
  });
  it("does not refresh while idle", () => {
    const http = vi.fn(),
      m = new OAuthManager(
        http,
        () => ({ ...c }),
        async () => {},
      );
    expect(http).not.toHaveBeenCalled();
    m.lock();
    expect(http).not.toHaveBeenCalled();
  });
  it("exchanges code with PKCE and requires offline grant", async () => {
    const http = vi.fn(async (_request: HttpRequest) =>
      response({ refresh_token: c.refreshToken, scope: DRIVE_SCOPE }),
    );
    const result = await exchangeCode(
      http,
      c.clientId,
      c.clientSecret,
      "code",
      "verifier",
      "http://127.0.0.1:123/callback",
    );
    expect(result.clientType).toBe("desktop");
    expect(http.mock.calls[0]![0]!.body).toContain("code_verifier=verifier");
    await expect(
      exchangeCode(
        async () => response({}),
        c.clientId,
        "",
        "code",
        "v",
        "uri",
      ),
    ).rejects.toThrow("offline");
  });
});

it("shares a single token refresh and rotation across simultaneous Drive requests", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const credentials = { ...c };
  const http = vi.fn(async () => {
    await wait;
    return response({
      access_token: "shared",
      refresh_token: "rotated",
      expires_in: 3600,
    });
  });
  const persist = vi.fn(async () => {});
  const manager = new OAuthManager(http, () => credentials, persist);
  const requests = Array.from({ length: 8 }, () => manager.token());
  expect(http).toHaveBeenCalledOnce();
  release();
  expect(await Promise.all(requests)).toEqual(Array(8).fill("shared"));
  expect(credentials.refreshToken).toBe("rotated");
  expect(persist).toHaveBeenCalledOnce();
  expect(await manager.token()).toBe("shared");
  expect(http).toHaveBeenCalledOnce();
});

it("discards a pending token response after credentials are locked", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const manager = new OAuthManager(
    async () => {
      await wait;
      return response({ access_token: "late", expires_in: 3600 });
    },
    () => ({ ...c }),
    async () => {},
  );
  const task = manager.token();
  manager.lock();
  release();
  await expect(task).rejects.toThrow("locked");
  expect(manager.expiresAt).toBeUndefined();
});

it("allows a manual refresh after a shared refresh fails", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const manager = new OAuthManager(
    async () => {
      if (++calls === 1) {
        await wait;
        return response({ error: "invalid_grant" }, 400);
      }
      return response({ access_token: "recovered", expires_in: 3600 });
    },
    () => ({ ...c }),
    async () => {},
  );
  const pending = Promise.allSettled([manager.token(), manager.token()]);
  release();
  expect((await pending).every((item) => item.status === "rejected")).toBe(
    true,
  );
  expect(calls).toBe(1);
  expect(await manager.token()).toBe("recovered");
  expect(calls).toBe(2);
});
