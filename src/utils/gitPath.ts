export function isGitMetadata(path: string): boolean {
  return path.split("/").some((part) => part.toLowerCase() === ".git");
}
