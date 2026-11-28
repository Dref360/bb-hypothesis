// Minimal path globs for RESEARCH.md's editable/protected lists.
// `**` matches across directories, `*` and `?` stay within one segment.
// A pattern without glob characters matches that file or anything under that directory.

function toRegExp(pattern: string): RegExp {
  const clean = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!/[*?]/.test(clean)) {
    const literal = clean.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${literal}(?:/.*)?$`);
  }
  let out = "";
  for (let i = 0; i < clean.length; i += 1) {
    const char = clean[i] as string;
    if (char === "*") {
      if (clean[i + 1] === "*") {
        const slash = clean[i + 2] === "/";
        // `dir/**` also matches `dir` itself.
        if (i + 2 === clean.length && out.endsWith("/")) {
          out = `${out.slice(0, -1)}(?:/.*)?`;
        } else {
          out += slash ? "(?:.*/)?" : ".*";
        }
        i += slash ? 2 : 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

export function matchesAny(path: string, patterns: readonly string[]): boolean {
  const normalized = path.replace(/^\.\//, "");
  return patterns.some((pattern) => toRegExp(pattern).test(normalized));
}
