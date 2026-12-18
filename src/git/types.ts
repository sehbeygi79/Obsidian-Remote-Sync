export interface GitAuth {
  username: string;
  token: string;
}
export interface GitCredentialStore {
  list(): string[];
  load(remote: string): Promise<GitAuth | null>;
  save(remote: string, auth: GitAuth): Promise<void>;
  forget(remote: string): Promise<void>;
}
export interface GitFile {
  path: string;
  oid: string;
  mode: number;
}
export interface GitChange {
  path: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflict?: boolean;
  stagedCode?: string;
  workCode?: string;
}
export interface GitRepo {
  branch: string | null;
  head: string | null;
  remote: string | null;
  upstream: string | null;
  pending: boolean;
}
export interface GitCommit {
  oid: string;
  subject: string;
  author: string;
  timestamp: number;
  pushed?: boolean;
}
export interface GitRemote {
  name: string;
  url: string;
}
export interface GitIdentity {
  name: string;
  email: string;
}
export interface GitBackend {
  repo(): Promise<GitRepo>;
  status(): Promise<GitChange[]>;
  index(): Promise<string>;
  tracked(): Promise<string[]>;
  tree(oid: string): Promise<GitFile[]>;
  parent(oid: string): Promise<string | null>;
  blob(oid: string, path: string): Promise<Uint8Array>;
  history(
    depth: number,
    oid?: string,
    paths?: string[],
    since?: string,
  ): Promise<GitCommit[]>;
  ancestry(ancestor: string, descendant: string): Promise<boolean>;
  resolveRef(ref: string): Promise<string | null>;
  diff(path: string, staged: boolean): Promise<string | null>;
  indexBlob?(path: string): Promise<Uint8Array | null>;
  remotes(): Promise<GitRemote[]>;
  remoteUrl(name: string, push?: boolean): Promise<string | null>;
  configureRemote(
    branch: string,
    remote: string,
    url: string,
    upstream: string,
  ): Promise<void>;
  bindRemote(branch: string, remote: string, upstream: string): Promise<void>;
  removeRemote(remote: string): Promise<void>;
  identity(): Promise<GitIdentity>;
  stage(path: string, deleted: boolean): Promise<void>;
  unstage(path: string, head: string | null): Promise<void>;
  commit(
    message: string,
    author: { name: string; email: string },
  ): Promise<string>;
  init(): Promise<void>;
  clone(url: string, auth: GitAuth, branch?: string): Promise<void>;
  materialize(branch: string): Promise<void>;
  prepareEmpty(branch: string): Promise<void>;
  fetch(
    url: string,
    remote: string,
    branch: string,
    auth: GitAuth,
  ): Promise<string | null>;
  push(url: string, branch: string, oid: string, auth: GitAuth): Promise<void>;
  updateRemoteRef(remote: string, branch: string, oid: string): Promise<void>;
  advance(repo: GitRepo, oid: string): Promise<void>;
}
