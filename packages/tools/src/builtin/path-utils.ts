import { realpath } from "node:fs/promises";
import path from "node:path";

/** Default directory names skipped by directory traversal tools unless explicitly included. */
export const DEFAULT_IGNORED_DIRS = new Set([".git", "node_modules"]);

/** Converts platform path separators to POSIX forward slashes. */
export function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

/** Formats an unknown thrown value into a concise message string. */
export function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isOutsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    relative.startsWith("../") ||
    path.isAbsolute(relative)
  );
}

/** Resolves a target path inside `workspaceRoot` and rejects escapes outside it. */
export function resolveConfinedPath(
  workspaceRoot: string,
  targetPath: string,
): { ok: true; resolved: string; relative: string } | { ok: false; error: string } {
  if (targetPath.includes("\0")) {
    return { ok: false, error: "Path contains null byte." };
  }
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(root, targetPath);
  if (isOutsideRoot(root, resolved)) {
    return {
      ok: false,
      error: `Path "${targetPath}" escapes workspace root "${root}".`,
    };
  }

  const relative = path.relative(root, resolved);
  const normalizedRel = relative.length === 0 ? "." : toPosixPath(relative);
  return { ok: true, resolved, relative: normalizedRel };
}

/** Resolves a path inside `workspaceRoot` and verifies symlink realpath confinement. */
export async function resolveRealConfinedPath(
  workspaceRoot: string,
  targetPath: string,
): Promise<{ ok: true; resolved: string; relative: string } | { ok: false; error: string }> {
  const confined = resolveConfinedPath(workspaceRoot, targetPath);
  if (!confined.ok) {
    return confined;
  }

  try {
    const realRoot = await realpath(path.resolve(workspaceRoot));
    let probe = confined.resolved;
    while (true) {
      try {
        const realProbe = await realpath(probe);
        if (isOutsideRoot(realRoot, realProbe)) {
          return {
            ok: false,
            error: `Path "${targetPath}" resolves outside workspace root "${realRoot}".`,
          };
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          const parent = path.dirname(probe);
          if (parent === probe) {
            break;
          }
          probe = parent;
          continue;
        }
        return {
          ok: false,
          error: `Failed to resolve path "${targetPath}": ${formatErrorMessage(err)}`,
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: `Failed to resolve workspace root: ${formatErrorMessage(err)}`,
    };
  }

  return confined;
}
