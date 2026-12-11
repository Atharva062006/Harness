function escapeRegexChars(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globBodyToRegExp(pattern: string): string {
  let regex = "";
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }

    if (ch === "{") {
      const closeIdx = pattern.indexOf("}", i + 1);
      if (closeIdx !== -1) {
        const inner = pattern.slice(i + 1, closeIdx);
        const parts = inner.split(",").map((part) => globBodyToRegExp(part));
        regex += `(?:${parts.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }

    if (ch === "[") {
      const closeIdx = pattern.indexOf("]", i + 1);
      if (closeIdx !== -1) {
        regex += pattern.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }

    regex += escapeRegexChars(ch);
    i += 1;
  }

  return regex;
}

/** Converts a glob pattern (supporting `*`, `**`, `?`, `{a,b}`, `[abc]`) to a RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  return new RegExp(`^${globBodyToRegExp(normalized)}$`);
}
