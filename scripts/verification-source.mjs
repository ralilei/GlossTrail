import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

// An extracted build must never inherit a parent project's Git identity.
// Invalid or unreadable local metadata is a failure, not a source archive.
export function checkoutHead(root) {
  const metadata = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  if (!metadata) return null;
  if (!metadata.isDirectory() && !metadata.isFile()) throw new Error("Invalid verification Git metadata");
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root), GIT_OPTIONAL_LOCKS: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[key];
  const head = execFileSync("git", ["-C", root, "rev-parse", "--verify", "HEAD^{commit}"], {
    encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error("Invalid verification Git revision");
  return head;
}

export function verificationDigest(root, files) {
  const rows = files.map(file => {
    const name = relative(root, file.path).split(sep).join("/");
    if (!name || name === ".." || name.startsWith("../")) throw new Error("Verification input outside project");
    return JSON.stringify([name, file.bytes, file.sha256]);
  });
  return createHash("sha256").update(rows.sort().join("\n")).digest("hex");
}
