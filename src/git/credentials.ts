import type { GitAuth } from "./types";

export const LEGACY_GIT_CREDENTIALS_FILE = "git-credentials.json";
const LEGACY_ERROR = "Stored Git credentials could not be read.";

export function validateGitAuth(input: {
  username?: string;
  token?: string;
}): GitAuth {
  const username = input.username?.trim() ?? "";
  const token = input.token?.trim() ?? "";
  if (
    !/^[\w-]+$/u.test(username) ||
    !token ||
    token.length > 4096 ||
    /\s/u.test(token)
  )
    throw new Error(
      "Enter your GitHub username and a valid personal access token.",
    );
  return { username, token };
}

export function validateGitCredentialRemote(remote: unknown): string {
  if (
    typeof remote !== "string" ||
    !remote ||
    remote.length > 256 ||
    /\s/u.test(remote) ||
    [...remote].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    remote === "." ||
    remote === ".." ||
    remote.includes("..") ||
    remote.startsWith("-") ||
    remote.endsWith(".")
  )
    throw new Error("Invalid Git remote name");
  return remote;
}

export function parseLegacyGitCredentials(raw: string): Map<string, GitAuth> {
  const credentials = new Map<string, GitAuth>();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(LEGACY_ERROR);
  }
  const source = data as { version?: unknown; remotes?: unknown };
  if (
    !source ||
    typeof source !== "object" ||
    source.version !== 1 ||
    !Array.isArray(source.remotes)
  )
    throw new Error(LEGACY_ERROR);
  for (const value of source.remotes) {
    const item = value as {
      remote?: unknown;
      username?: unknown;
      token?: unknown;
    };
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.remote !== "string" ||
      typeof item.username !== "string" ||
      typeof item.token !== "string"
    )
      throw new Error(LEGACY_ERROR);
    try {
      const name = validateGitCredentialRemote(item.remote);
      if (credentials.has(name)) throw new Error(LEGACY_ERROR);
      credentials.set(
        name,
        validateGitAuth({ username: item.username, token: item.token }),
      );
    } catch {
      throw new Error(LEGACY_ERROR);
    }
  }
  return credentials;
}

export async function migrateLegacyGitCredentials(
  adapter: {
    exists(path: string): Promise<boolean>;
    read(path: string): Promise<string>;
    remove(path: string): Promise<void>;
  },
  file: string,
  store: {
    load(remote: string): Promise<GitAuth | null>;
    save(remote: string, auth: GitAuth): Promise<void>;
  },
): Promise<void> {
  if (!(await adapter.exists(file))) return;
  const legacy = parseLegacyGitCredentials(await adapter.read(file));
  for (const [remote, auth] of legacy) {
    if (!(await store.load(remote))) await store.save(remote, auth);
  }
  await adapter.remove(file);
}
