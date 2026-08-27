import path from "node:path";

export function defaultWorkspace(envName) {
  return path.resolve(process.env[envName] || process.cwd());
}
