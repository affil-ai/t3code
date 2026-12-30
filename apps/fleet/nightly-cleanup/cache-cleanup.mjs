import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const CACHE_IDLE_MS = 24 * 60 * 60 * 1000;
// `.next` whole, not only `.next/cache`: build and dev output is most of what an idle worktree
// holds beyond its source, and `next build` or `next dev` writes it again.
const CACHE_NAMES = ["node_modules", ".turbo", ".next"];
const LIMIT_MS = 20000;
const MAX_ENTRIES = 500000;

function within(child, parent) {
  return child === parent || child.startsWith(parent + NodePath.sep);
}
function fail(reason) {
  throw new Error(reason);
}
function present(file) {
  try {
    NodeFS.lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
function noSymlinkAncestors(target) {
  for (let current = target; ; current = NodePath.dirname(current)) {
    const stat = NodeFS.lstatSync(current);
    if (stat.isSymbolicLink()) fail("cache-path-or-ancestor-symlink");
    if (current === NodePath.dirname(current)) break;
  }
  if (NodeFS.realpathSync(target) !== target) fail("cache-noncanonical-path");
}

export function allowedCachePath(worktree, target) {
  if (!NodePath.isAbsolute(target) || NodePath.normalize(target) !== target) return false;
  const relative = NodePath.relative(worktree, target).split(NodePath.sep).join("/");
  return CACHE_NAMES.some(
    (name) =>
      relative === name ||
      ["apps", "packages"].some((group) => {
        const parts = relative.split("/");
        return (
          parts[0] === group &&
          parts[1] &&
          !parts[1].startsWith(".") &&
          parts.slice(2).join("/") === name
        );
      }),
  );
}

export function cachePaths(worktree) {
  const roots = [worktree];
  for (const group of ["apps", "packages"]) {
    const directory = NodePath.join(worktree, group);
    if (!present(directory)) continue;
    noSymlinkAncestors(directory);
    if (!NodeFS.lstatSync(directory).isDirectory()) fail("cache-package-container-not-directory");
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      // A symlink package root is not a place in this worktree to clean.
      if (entry.isSymbolicLink()) fail("cache-package-root-symlink");
      if (entry.isDirectory()) roots.push(NodePath.join(directory, entry.name));
    }
  }
  return roots
    .flatMap((root) => CACHE_NAMES.map((name) => NodePath.join(root, name)))
    .filter(present)
    .sort();
}

function protectedName(name) {
  name = name.toLowerCase();
  return (
    name === ".git" ||
    name.startsWith(".env") ||
    name.endsWith(".env") ||
    [
      ".npmrc",
      ".yarnrc",
      ".yarnrc.yml",
      ".netrc",
      ".aws",
      ".ssh",
      ".gnupg",
      "credentials",
      "credentials.json",
      "secrets",
      "secrets.json",
      "secrets.yaml",
      "secrets.yml",
      "id_rsa",
      "id_ed25519",
    ].includes(name.toLowerCase()) ||
    /\.(pem|key|p12|pfx|keystore)$/i.test(name)
  );
}

// Packages in node_modules/.pnpm/<name@version>/node_modules/<name>/ ship fixtures with
// protected names (keys, .env examples). One may go only while its inode has a hard link
// outside this cache, and a directory only if every file beneath it does. Git metadata,
// symlinks, single-link files and anything outside a package directory still block.
function insidePnpmPackage(cache, file) {
  if (NodePath.basename(cache) !== "node_modules") return false;
  const parts = NodePath.relative(cache, file).split(NodePath.sep);
  if (
    parts[0] !== ".pnpm" ||
    !parts[1] ||
    parts[1] === "node_modules" ||
    parts[1].startsWith(".") ||
    parts[2] !== "node_modules" ||
    !parts[3] ||
    parts[3].startsWith(".")
  )
    return false;
  const packageDepth = parts[3].startsWith("@") ? 5 : 4;
  if (packageDepth === 5 && (!parts[4] || parts[4].startsWith("."))) return false;
  return parts.length > packageDepth;
}

function storeLinkedFile(stat) {
  return stat.isFile() && stat.nlink > 1;
}

function mountPaths() {
  return NodeFS.readFileSync("/proc/self/mountinfo", "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const mount = line.split(" ")[4];
      if (!mount?.startsWith("/")) fail("cache-mount-inventory-unavailable");
      return mount.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    });
}

function assertGitBoundary(worktree, target, git) {
  // Package directories may themselves be repositories. Do not enter those.
  for (
    let parent = NodePath.dirname(target);
    parent !== worktree;
    parent = NodePath.dirname(parent)
  ) {
    if (!within(parent, worktree)) fail("cache-outside-worktree");
    if (present(NodePath.join(parent, ".git"))) fail("cache-nested-git-or-worktree");
  }
  const registered = git(worktree, "worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((part) => part.startsWith("worktree "))
    .map((part) => part.slice(9));
  if (!registered.includes(worktree)) fail("cache-worktree-registration-unknown");
  if (registered.some((p) => p !== worktree && within(p, target)))
    fail("cache-nested-git-or-worktree");
}

function assertIgnoredUntracked(worktree, target, git) {
  const relative = NodePath.relative(worktree, target).split(NodePath.sep).join("/");
  const literal = `:(literal)${relative}`;
  if (
    git(worktree, "ls-files", "--cached", "-z", "--", literal) ||
    git(worktree, "ls-tree", "-r", "--name-only", "-z", "HEAD", "--", literal)
  ) {
    fail("cache-contains-tracked-files");
  }
  try {
    git(worktree, "check-ignore", "--quiet", "--", relative + "/");
  } catch {
    fail("cache-directory-not-ignored");
  }
  if (git(worktree, "ls-files", "--others", "--exclude-standard", "-z", "--", literal)) {
    fail("cache-contains-unignored-files");
  }
}

function inspect(worktree, target, git) {
  if (!allowedCachePath(worktree, target)) fail("cache-path-not-allowlisted");
  noSymlinkAncestors(target);
  assertGitBoundary(worktree, target, git);
  assertIgnoredUntracked(worktree, target, git);
  const mounts = mountPaths();
  if (mounts.some((mount) => within(mount, target))) fail("cache-contains-mount");
  const root = NodeFS.lstatSync(target);
  if (!root.isDirectory()) fail("cache-target-not-directory");
  const deadline = Date.now() + LIMIT_MS;
  const entries = [];
  let bytes = 0,
    apparentBytes = 0,
    sharedHardlinkBytes = 0,
    symlinks = 0,
    storeLinkedProtectedEntries = 0;
  function visit(file, underProtected) {
    if (Date.now() > deadline || entries.length >= MAX_ENTRIES) fail("cache-scan-limit");
    const stat = NodeFS.lstatSync(file);
    if (stat.dev !== root.dev) fail("cache-cross-device-entry");
    const name = NodePath.basename(file);
    const isProtected = protectedName(name);
    let storeLinked = false;
    if (isProtected || underProtected) {
      // Only package-store copies are exempt. Never .git, symlinks or single-link files.
      if (
        name.toLowerCase() === ".git" ||
        !insidePnpmPackage(target, file) ||
        !(stat.isDirectory() || storeLinkedFile(stat))
      ) {
        fail("cache-contains-env-secret-or-git-metadata");
      }
      storeLinked = stat.isFile();
      if (isProtected) storeLinkedProtectedEntries++;
    }
    if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink()) fail("cache-special-file");
    const allocated = stat.blocks * 512;
    if (!Number.isFinite(allocated)) fail("cache-size-unavailable");
    if (stat.isFile()) {
      apparentBytes += stat.size;
      if (stat.nlink > 1) sharedHardlinkBytes += allocated;
      else bytes += allocated;
    } else {
      bytes += allocated;
      if (stat.isSymbolicLink()) symlinks++;
    }
    entries.push(storeLinked ? { file, stat, storeLinked } : { file, stat });
    if (stat.isDirectory()) {
      const protectedTree = underProtected || isProtected;
      for (const child of NodeFS.readdirSync(file))
        visit(NodePath.join(file, child), protectedTree);
    }
  }
  visit(target, false);
  // Several packages in this tree can share one inode. Count all names,
  // including unprotected ones, before allowing a protected fixture.
  const protectedLinks = new Map();
  for (const entry of entries) if (entry.storeLinked) protectedLinks.set(entry.stat.ino, 0);
  if (protectedLinks.size) {
    for (const entry of entries) {
      if (protectedLinks.has(entry.stat.ino)) {
        entry.storeLinked = true;
        protectedLinks.set(entry.stat.ino, protectedLinks.get(entry.stat.ino) + 1);
      }
    }
    for (const entry of entries) {
      if (entry.storeLinked && entry.stat.nlink <= protectedLinks.get(entry.stat.ino))
        fail("cache-contains-env-secret-or-git-metadata");
    }
  }
  return {
    entries,
    bytes,
    apparentBytes,
    sharedHardlinkBytes,
    symlinks,
    storeLinkedProtectedEntries,
  };
}

export function inspectCache(worktree, target, git) {
  try {
    const { entries, ...sizes } = inspect(worktree, target, git);
    return {
      path: target,
      classification: "reclaimable",
      reasons: [],
      ...sizes,
      entries: entries.length,
    };
  } catch (error) {
    const reason = error.message.startsWith("cache-")
      ? error.message
      : "cache-check-failed-or-timed-out";
    return {
      path: target,
      classification: "retained-data",
      reasons: [reason],
      bytes: 0,
      apparentBytes: 0,
      sharedHardlinkBytes: 0,
      storeLinkedProtectedEntries: 0,
      sizeUnknown: true,
    };
  }
}

export function removeCache(worktree, target, git, beforeRemove) {
  // Validate the whole manifest before the first write. Never recursively remove
  // or follow links. Recheck identities and parents before each individual unlink.
  const snapshot = inspect(worktree, target, git);
  const protectionReasons = beforeRemove();
  if (protectionReasons.length) return { path: target, removed: false, reasons: protectionReasons };
  let removedEntries = 0;
  try {
    // Runtime inventory may take time. Do not rely on Git state or directory
    // identities captured before that check.
    noSymlinkAncestors(target);
    assertGitBoundary(worktree, target, git);
    assertIgnoredUntracked(worktree, target, git);
    if (mountPaths().some((mount) => within(mount, target))) fail("cache-contains-mount");
    for (const { file, stat } of snapshot.entries) {
      const current = NodeFS.lstatSync(file);
      if (
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.mode !== stat.mode ||
        current.mtimeMs !== stat.mtimeMs ||
        current.ctimeMs !== stat.ctimeMs
      ) {
        fail("cache-entry-changed-before-removal");
      }
    }
    // Removing one link changes ctime for every remaining name. Allow only
    // the exact link-count changes already performed by this pass.
    const unlinked = new Map();
    for (const { file, stat, storeLinked } of snapshot.entries.toReversed()) {
      noSymlinkAncestors(NodePath.dirname(file));
      const current = NodeFS.lstatSync(file);
      const prior = unlinked.get(stat.ino) || 0;
      if (
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.mode !== stat.mode ||
        (!stat.isDirectory() &&
          (current.mtimeMs !== stat.mtimeMs ||
            current.size !== stat.size ||
            current.nlink !== stat.nlink - prior ||
            (!prior && current.ctimeMs !== stat.ctimeMs)))
      ) {
        fail("cache-entry-changed-during-removal");
      }
      // A protected-name file is only removable while another link still holds its bytes.
      if (storeLinked && !storeLinkedFile(current)) fail("cache-protected-entry-lost-store-link");
      if (stat.isDirectory()) NodeFS.rmdirSync(file);
      else {
        NodeFS.unlinkSync(file);
        if (stat.isFile() && stat.nlink > 1) unlinked.set(stat.ino, prior + 1);
      }
      removedEntries++;
    }
    if (present(target)) fail("cache-removal-not-verified");
    return { path: target, removed: true, removedEntries, estimatedCandidateBytes: snapshot.bytes };
  } catch (error) {
    // Partial deletion is possible if another process races cleanup. Never report
    // a complete reclaim or retry with force.
    return {
      path: target,
      removed: false,
      removedEntries,
      reasons: [error.message.startsWith("cache-") ? error.message : "cache-removal-interrupted"],
      partial: removedEntries > 0,
    };
  }
}
