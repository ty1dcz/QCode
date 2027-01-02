// Isolated Git worktree manager for risky refactors.
// Zero external dependencies; uses child_process.execFile strictly without shell interpolation.
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_HASH_RE = /^[a-f0-9]{16}$/;
const VALID_COMMIT_RE = /^[a-f0-9]{40,64}$/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_REF_CHARS_RE = /[~^:?*[\]\\]/;
const MAX_BRANCH_LENGTH = 200;
const MAX_BASE_REF_LENGTH = 256;
const MAX_LABEL_LENGTH = 160;
const MAX_DIFF_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MANIFEST_VERSION = 1;
const DEFAULT_BRANCH_PREFIX = 'q-wt/';

/**
 * Create a structured Error with HTTP-friendly `statusCode` and machine-readable `code`.
 *
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @param {Record<string, any>} [extra]
 * @returns {Error & { statusCode: number, code: string } & Record<string, any>}
 */
function createWorktreeError(message, statusCode, code, extra = {}) {
  const err = /** @type {Error & { statusCode: number, code: string } & Record<string, any>} */ (
    new Error(message)
  );
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Normalize OS path separators to POSIX forward slashes for stable metadata/diff outputs.
 *
 * @param {string} value
 * @returns {string}
 */
function toPosixPath(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

/**
 * Resolve symlinks and Windows 8.3 short paths on the deepest existing prefix of `targetPath`.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function realpathWithMissingTail(targetPath) {
  const resolved = path.resolve(String(targetPath ?? ''));
  const missingParts = [];
  let current = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return missingParts.length > 0
        ? path.join(real, ...missingParts.reverse())
        : real;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missingParts.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Normalize a filesystem path (symlinks, Windows 8.3 short names, and casing) for comparisons.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalForCompare(targetPath) {
  const real = realpathWithMissingTail(targetPath);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Return true if `targetPath` is strictly nested inside `parentDir`.
 *
 * @param {string} parentDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isStrictlyInsideDir(parentDir, targetPath) {
  const rel = path.relative(canonicalForCompare(parentDir), canonicalForCompare(targetPath));
  return Boolean(
    rel &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith('../') &&
    !path.isAbsolute(rel)
  );
}

/**
 * Return true when `targetPath` exists on disk and is a directory.
 *
 * @param {string} targetPath
 * @returns {boolean}
 */
function isExistingDirectory(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` without splitting a multi-byte character.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) {
    return { text: String(text ?? ''), truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true
  };
}

/**
 * Validate a worktree ID against `/^[a-zA-Z0-9_-]{1,64}$/` and Windows reserved names.
 *
 * @param {unknown} rawId
 * @returns {string}
 */
function validateWorktreeId(rawId) {
  if (typeof rawId !== 'string' || !VALID_ID_RE.test(rawId) || WINDOWS_RESERVED_NAME_RE.test(rawId)) {
    throw createWorktreeError(
      'Invalid worktree id. Must match /^[a-zA-Z0-9_-]{1,64}$/ and not be a reserved name.',
      400,
      'INVALID_WORKTREE_ID'
    );
  }
  return rawId;
}

/**
 * Validate a Git branch name against option injection, traversal, control chars, and invalid ref syntax.
 *
 * @param {unknown} rawBranch
 * @returns {string}
 */
function validateBranchName(rawBranch) {
  if (typeof rawBranch !== 'string') {
    throw createWorktreeError('Invalid branch name. Must be a string.', 400, 'INVALID_BRANCH_NAME');
  }
  const branch = rawBranch;
  if (
    !branch ||
    branch.length > MAX_BRANCH_LENGTH ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.includes('@{') ||
    /\s/.test(branch) ||
    CONTROL_CHAR_RE.test(branch) ||
    FORBIDDEN_REF_CHARS_RE.test(branch)
  ) {
    throw createWorktreeError(`Invalid branch name: ${branch || '(empty)'}`, 400, 'INVALID_BRANCH_NAME');
  }
  const segments = branch.split('/');
  for (const seg of segments) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.lock')) {
      throw createWorktreeError(`Invalid branch name segment in: ${branch}`, 400, 'INVALID_BRANCH_NAME');
    }
  }
  return branch;
}

/**
 * Validate a Git base ref / commit-ish against option injection, ranges, whitespace, and control chars.
 *
 * @param {unknown} rawBaseRef
 * @returns {string}
 */
function validateBaseRef(rawBaseRef) {
  const baseRef = rawBaseRef === undefined ? 'HEAD' : rawBaseRef;
  if (
    typeof baseRef !== 'string' ||
    !baseRef ||
    baseRef.length > MAX_BASE_REF_LENGTH ||
    baseRef.startsWith('-') ||
    baseRef.includes('..') ||
    baseRef.includes('@{') ||
    baseRef.includes('\\') ||
    /\s/.test(baseRef) ||
    CONTROL_CHAR_RE.test(baseRef)
  ) {
    throw createWorktreeError('Invalid baseRef.', 400, 'INVALID_BASE_REF');
  }
  return baseRef;
}

/**
 * Sanitize optional human-readable worktree label.
 *
 * @param {unknown} rawLabel
 * @returns {string}
 */
function sanitizeLabel(rawLabel) {
  if (rawLabel === undefined || rawLabel === null) return '';
  return String(rawLabel)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
}

/**
 * Validate and normalize an optional commit message.
 *
 * @param {unknown} rawMessage
 * @param {string} fallback
 * @returns {string}
 */
function normalizeCommitMessage(rawMessage, fallback) {
  if (rawMessage === undefined || rawMessage === null) return fallback;
  if (typeof rawMessage !== 'string') {
    throw createWorktreeError('Commit message must be a string.', 400, 'INVALID_COMMIT_MESSAGE');
  }
  if (rawMessage.includes('\0')) {
    throw createWorktreeError('Commit message must not contain null bytes.', 400, 'INVALID_COMMIT_MESSAGE');
  }
  const cleaned = rawMessage.trim();
  return cleaned || fallback;
}

/**
 * Validate `storageRoot` or `repoRoot` path string.
 *
 * @param {unknown} rawPath
 * @param {string} code
 * @param {string} label
 * @returns {string}
 */
function validateDirPathInput(rawPath, code, label) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || CONTROL_CHAR_RE.test(rawPath)) {
    throw createWorktreeError(`Invalid ${label}.`, 400, code);
  }
  return path.resolve(rawPath.trim());
}

/**
 * Compute a stable 16-hex-char SHA-256 hash for a canonical repository root.
 *
 * @param {string} repoRoot
 * @returns {string}
 */
function computeRepoHash(repoRoot) {
  return createHash('sha256')
    .update(canonicalForCompare(repoRoot))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Parse a NUL-separated Git path list into deduplicated POSIX relative paths.
 *
 * @param {string} output
 * @returns {string[]}
 */
function parseNulPathList(output) {
  if (!output) return [];
  return output
    .split('\0')
    .filter(Boolean)
    .map((entry) => toPosixPath(entry));
}

/**
 * Parse `git status --porcelain=v1 -z -uall` output into dirty state and affected paths.
 *
 * @param {string} output
 * @returns {{ dirty: boolean, files: string[] }}
 */
function parsePorcelainStatusZ(output) {
  if (!output) {
    return { dirty: false, files: [] };
  }
  const tokens = output.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const filePath = toPosixPath(token.slice(3));
    if (filePath) files.push(filePath);
    // In porcelain v1 -z, renames/copies include a second NUL-terminated original path token.
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < tokens.length) {
      const origPath = toPosixPath(tokens[i + 1]);
      if (origPath) files.push(origPath);
      i += 1;
    }
  }
  return {
    dirty: files.length > 0,
    files
  };
}

/**
 * Format a compact error detail from a Git subprocess failure.
 *
 * @param {any} err
 * @returns {string}
 */
function formatGitErrorDetail(err) {
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
  return stderr || stdout || err?.message || 'Git command failed';
}

/**
 * Create a manager for isolated Git worktrees stored under `<storageRoot>/worktrees/<repoHash>/<id>`,
 * persisted via `<storageRoot>/worktrees/manifest.json`.
 *
 * @param {{ storageRoot: string, gitPath?: string }} options
 */
export function createWorktreeManager({ storageRoot, gitPath = 'git' } = {}) {
  const resolvedStorageRoot = validateDirPathInput(
    storageRoot,
    'INVALID_STORAGE_ROOT',
    'storageRoot'
  );
  const gitExecutable = typeof gitPath === 'string' && gitPath.trim() && !CONTROL_CHAR_RE.test(gitPath)
    ? gitPath.trim()
    : 'git';
  const worktreesRoot = path.resolve(resolvedStorageRoot, 'worktrees');
  const manifestPath = path.join(worktreesRoot, 'manifest.json');

  // Simple async mutex to serialize manifest updates and worktree lifecycle operations.
  let opChain = Promise.resolve();
  const withLock = (fn) => {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  /**
   * Execute Git without shell interpolation.
   *
   * @param {string} cwd
   * @param {string[]} args
   * @returns {Promise<{ stdout: string, stderr: string }>}
   */
  const runGit = async (cwd, args) => {
    const result = await execFileAsync(gitExecutable, args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0'
      }
    });
    return {
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? '')
    };
  };

  /**
   * Verify `repoRoot` is an existing, non-bare Git repository and return its canonical top-level path.
   *
   * @param {unknown} repoRoot
   * @returns {Promise<string>}
   */
  const resolveGitRepoRoot = async (repoRoot) => {
    const resolved = validateDirPathInput(repoRoot, 'INVALID_REPO_ROOT', 'repoRoot');
    if (!isExistingDirectory(resolved)) {
      throw createWorktreeError(
        `Repository directory does not exist or is not a directory: ${resolved}`,
        400,
        'INVALID_REPO_ROOT'
      );
    }
    let topLevel;
    try {
      const res = await runGit(resolved, ['rev-parse', '--show-toplevel']);
      topLevel = res.stdout.trim();
    } catch (err) {
      throw createWorktreeError(
        `Not a Git repository: ${resolved} (${formatGitErrorDetail(err)})`,
        400,
        'NOT_A_GIT_REPO'
      );
    }
    if (!topLevel) {
      throw createWorktreeError(`Not a Git repository: ${resolved}`, 400, 'NOT_A_GIT_REPO');
    }
    let isBare = false;
    try {
      const bareRes = await runGit(topLevel, ['rev-parse', '--is-bare-repository']);
      isBare = bareRes.stdout.trim() === 'true';
    } catch {
      isBare = false;
    }
    if (isBare) {
      throw createWorktreeError(`Bare Git repositories are not supported: ${resolved}`, 400, 'BARE_GIT_REPO');
    }
    return path.resolve(topLevel);
  };

  /**
   * Compute and verify a strictly contained worktree directory path.
   *
   * @param {string} repoHash
   * @param {string} id
   * @returns {string}
   */
  const resolveContainedWorktreePath = (repoHash, id) => {
    if (typeof repoHash !== 'string' || !VALID_HASH_RE.test(repoHash)) {
      throw createWorktreeError('Invalid repository hash in worktree manifest.', 500, 'MANIFEST_CORRUPT');
    }
    const validId = validateWorktreeId(id);
    const repoDir = path.join(worktreesRoot, repoHash);
    const worktreePath = path.join(repoDir, validId);
    if (!isStrictlyInsideDir(worktreesRoot, repoDir) || !isStrictlyInsideDir(repoDir, worktreePath)) {
      throw createWorktreeError('Worktree path escapes storage root.', 400, 'INVALID_WORKTREE_PATH');
    }
    return worktreePath;
  };

  /**
   * Read manifest entries from disk. Returns empty list when manifest does not exist yet.
   *
   * @returns {{ version: number, worktrees: Array<any> }}
   */
  const readManifest = () => {
    let raw;
    try {
      raw = fs.readFileSync(manifestPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { version: MANIFEST_VERSION, worktrees: [] };
      }
      throw createWorktreeError(
        `Failed to read worktree manifest: ${err?.message || err}`,
        500,
        'MANIFEST_READ_ERROR'
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw createWorktreeError(
        `Corrupt worktree manifest JSON: ${err?.message || err}`,
        500,
        'MANIFEST_CORRUPT'
      );
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.worktrees)) {
      throw createWorktreeError('Corrupt worktree manifest schema.', 500, 'MANIFEST_CORRUPT');
    }
    return {
      version: MANIFEST_VERSION,
      worktrees: parsed.worktrees
    };
  };

  /**
   * Persist manifest atomically via temp file + rename inside `worktreesRoot`.
   *
   * @param {{ version: number, worktrees: Array<any> }} manifest
   */
  const writeManifest = (manifest) => {
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const tmpPath = path.join(worktreesRoot, `manifest.json.${process.pid}.${randomUUID()}.tmp`);
    const payload = `${JSON.stringify({ version: MANIFEST_VERSION, worktrees: manifest.worktrees }, null, 2)}\n`;
    try {
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, manifestPath);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw createWorktreeError(
        `Failed to write worktree manifest: ${err?.message || err}`,
        500,
        'MANIFEST_WRITE_ERROR'
      );
    }
  };

  /**
   * Return true if local branch `refs/heads/<branch>` exists in `repoRoot`.
   *
   * @param {string} repoRoot
   * @param {string} branch
   * @returns {Promise<boolean>}
   */
  const branchExists = async (repoRoot, branch) => {
    try {
      await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
      return true;
    } catch (err) {
      if (err?.code === 1) return false;
      throw createWorktreeError(
        `Failed to inspect Git branch ${branch}: ${formatGitErrorDetail(err)}`,
        500,
        'GIT_ERROR'
      );
    }
  };

  /**
   * Return true if a merge is currently in progress in `repoRoot` (`MERGE_HEAD` exists).
   *
   * @param {string} repoRoot
   * @returns {Promise<boolean>}
   */
  const hasMergeHead = async (repoRoot) => {
    try {
      await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Inspect live dirty status and changed file count for a worktree record.
   *
   * @param {any} record
   * @returns {Promise<{ exists: boolean, dirty: boolean, changedFiles: number }>}
   */
  const getLiveWorktreeState = async (record) => {
    const exists = isExistingDirectory(record.path);
    if (!exists) {
      return { exists: false, dirty: false, changedFiles: 0 };
    }
    const changedSet = new Set();
    let dirty = false;
    try {
      const statusRes = await runGit(record.path, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall']);
      const parsedStatus = parsePorcelainStatusZ(statusRes.stdout);
      dirty = parsedStatus.dirty;
      for (const file of parsedStatus.files) changedSet.add(file);
    } catch {
      return { exists: true, dirty: false, changedFiles: 0 };
    }
    if (typeof record.baseCommit === 'string' && VALID_COMMIT_RE.test(record.baseCommit)) {
      try {
        const diffNamesRes = await runGit(record.path, [
          '-c', 'core.quotepath=false',
          'diff', '--no-color', '--no-ext-diff', '--name-only', '-z',
          record.baseCommit, 'HEAD'
        ]);
        for (const file of parseNulPathList(diffNamesRes.stdout)) {
          changedSet.add(file);
        }
      } catch {
        // Ignore if baseCommit is unreachable; dirty count still reflects working tree.
      }
    }
    return {
      exists: true,
      dirty,
      changedFiles: changedSet.size
    };
  };

  /**
   * Safely remove a worktree directory and its branch (defense-in-depth containment checks).
   *
   * @param {any} record
   */
  const removeWorktreeAndBranch = async (record) => {
    const containedPath = resolveContainedWorktreePath(record.repoHash, record.id);
    if (canonicalForCompare(record.path) !== canonicalForCompare(containedPath)) {
      throw createWorktreeError('Worktree path in manifest does not match expected storage path.', 500, 'MANIFEST_CORRUPT');
    }
    const safeBranch = validateBranchName(record.branch);
    const repoExists = isExistingDirectory(record.repoRoot);
    let repoIsGit = false;

    if (repoExists) {
      try {
        await runGit(record.repoRoot, ['rev-parse', '--show-toplevel']);
        repoIsGit = true;
      } catch {
        repoIsGit = false;
      }
    }

    if (repoIsGit) {
      if (fs.existsSync(containedPath)) {
        try {
          await runGit(record.repoRoot, ['worktree', 'remove', '--force', '--', containedPath]);
        } catch {
          fs.rmSync(containedPath, { recursive: true, force: true });
          try {
            await runGit(record.repoRoot, ['worktree', 'prune']);
          } catch {
            // Best-effort prune after forced removal.
          }
        }
      } else {
        try {
          await runGit(record.repoRoot, ['worktree', 'prune']);
        } catch {
          // Best-effort prune when directory is already gone.
        }
      }

      if (await branchExists(record.repoRoot, safeBranch)) {
        await runGit(record.repoRoot, ['branch', '-D', '--', safeBranch]);
      }
    } else if (fs.existsSync(containedPath)) {
      fs.rmSync(containedPath, { recursive: true, force: true });
    }

    // Remove the per-repo container folder only if it is now empty.
    const repoDir = path.join(worktreesRoot, record.repoHash);
    if (isStrictlyInsideDir(worktreesRoot, repoDir)) {
      try {
        fs.rmdirSync(repoDir);
      } catch {
        // Non-empty or missing; ignore.
      }
    }
  };

  /**
   * Create an isolated Git worktree and branch (`q-wt/<id>` by default) for `repoRoot`.
   * Never mutates the main repository's checked-out branch or working tree.
   *
   * @param {{ repoRoot: string, label?: string, baseRef?: string, id?: string, branch?: string }} options
   */
  const createWorktree = async ({ repoRoot, label = '', baseRef = 'HEAD', id, branch } = {}) => {
    const canonicalRepoRoot = await resolveGitRepoRoot(repoRoot);
    const validatedBaseRef = validateBaseRef(baseRef);
    const wtId = id !== undefined ? validateWorktreeId(id) : `wt_${randomBytes(6).toString('hex')}`;
    const targetBranch = branch !== undefined
      ? validateBranchName(branch)
      : validateBranchName(`${DEFAULT_BRANCH_PREFIX}${wtId}`);
    const cleanLabel = sanitizeLabel(label);

    let baseCommit;
    try {
      const revRes = await runGit(canonicalRepoRoot, [
        'rev-parse', '--verify', '--end-of-options', `${validatedBaseRef}^{commit}`
      ]);
      baseCommit = revRes.stdout.trim();
    } catch (err) {
      throw createWorktreeError(
        `Invalid or unresolvable baseRef "${validatedBaseRef}": ${formatGitErrorDetail(err)}`,
        400,
        'INVALID_BASE_REF'
      );
    }

    return withLock(async () => {
      const manifest = readManifest();
      if (manifest.worktrees.some((item) => item.id === wtId)) {
        throw createWorktreeError(`Worktree id already exists: ${wtId}`, 409, 'WORKTREE_ALREADY_EXISTS');
      }
      if (await branchExists(canonicalRepoRoot, targetBranch)) {
        throw createWorktreeError(`Branch already exists: ${targetBranch}`, 409, 'BRANCH_ALREADY_EXISTS');
      }

      const repoHash = computeRepoHash(canonicalRepoRoot);
      const repoDir = path.join(worktreesRoot, repoHash);
      const worktreePath = resolveContainedWorktreePath(repoHash, wtId);
      if (fs.existsSync(worktreePath)) {
        throw createWorktreeError(`Worktree path already exists: ${worktreePath}`, 409, 'WORKTREE_PATH_EXISTS');
      }

      fs.mkdirSync(repoDir, { recursive: true });
      try {
        await runGit(canonicalRepoRoot, [
          'worktree', 'add', '-b', targetBranch, '--', worktreePath, baseCommit
        ]);
      } catch (err) {
        try {
          if (fs.existsSync(worktreePath)) {
            fs.rmSync(worktreePath, { recursive: true, force: true });
          }
          fs.rmdirSync(repoDir);
        } catch {
          // Best-effort cleanup.
        }
        throw createWorktreeError(
          `Failed to create Git worktree: ${formatGitErrorDetail(err)}`,
          400,
          'WORKTREE_CREATE_FAILED'
        );
      }

      const createdAt = new Date().toISOString();
      const record = {
        id: wtId,
        label: cleanLabel,
        repoRoot: canonicalRepoRoot,
        repoHash,
        branch: targetBranch,
        baseRef: validatedBaseRef,
        baseCommit,
        path: worktreePath,
        createdAt,
        status: 'active'
      };

      try {
        manifest.worktrees.push(record);
        writeManifest(manifest);
      } catch (err) {
        try {
          await removeWorktreeAndBranch(record);
        } catch {
          // Preserve manifest write error.
        }
        throw err;
      }

      return {
        id: record.id,
        label: record.label,
        repoRoot: record.repoRoot,
        branch: record.branch,
        baseRef: record.baseRef,
        path: record.path,
        createdAt: record.createdAt,
        status: 'active'
      };
    });
  };

  /**
   * List tracked worktrees (optionally filtered by `repoRoot`) with live `exists`, `dirty`, and `changedFiles`.
   *
   * @param {{ repoRoot?: string }} [options]
   */
  const listWorktrees = async ({ repoRoot } = {}) => {
    let filterRepoCmp = null;
    if (repoRoot !== undefined && repoRoot !== null && repoRoot !== '') {
      const validated = validateDirPathInput(repoRoot, 'INVALID_REPO_ROOT', 'repoRoot');
      if (isExistingDirectory(validated)) {
        try {
          filterRepoCmp = canonicalForCompare(await resolveGitRepoRoot(validated));
        } catch {
          filterRepoCmp = canonicalForCompare(validated);
        }
      } else {
        filterRepoCmp = canonicalForCompare(validated);
      }
    }

    const manifest = await withLock(async () => readManifest());
    const matched = filterRepoCmp
      ? manifest.worktrees.filter((entry) => canonicalForCompare(entry.repoRoot) === filterRepoCmp)
      : manifest.worktrees;

    const results = [];
    for (const entry of matched) {
      const live = await getLiveWorktreeState(entry);
      results.push({
        id: entry.id,
        label: entry.label || '',
        repoRoot: entry.repoRoot,
        branch: entry.branch,
        baseRef: entry.baseRef,
        path: entry.path,
        createdAt: entry.createdAt,
        status: entry.status || 'active',
        exists: live.exists,
        dirty: live.dirty,
        changedFiles: live.changedFiles
      });
    }
    return results;
  };

  /**
   * Compute combined diff (committed + staged + unstaged + untracked) for a worktree relative to its base commit.
   * Caps `diff` safely at 64 KB UTF-8 without breaking multi-byte characters.
   *
   * @param {string} id
   */
  const getWorktreeDiff = async (id) => {
    const wtId = validateWorktreeId(id);
    const manifest = await withLock(async () => readManifest());
    const record = manifest.worktrees.find((item) => item.id === wtId);
    if (!record) {
      throw createWorktreeError(`Worktree not found: ${wtId}`, 404, 'WORKTREE_NOT_FOUND');
    }
    if (!isExistingDirectory(record.path)) {
      throw createWorktreeError(`Worktree directory is missing: ${record.path}`, 404, 'WORKTREE_MISSING');
    }

    let baseCommit = typeof record.baseCommit === 'string' && VALID_COMMIT_RE.test(record.baseCommit)
      ? record.baseCommit
      : '';
    if (!baseCommit) {
      const revRes = await runGit(record.path, [
        'rev-parse', '--verify', '--end-of-options', `${validateBaseRef(record.baseRef)}^{commit}`
      ]);
      baseCommit = revRes.stdout.trim();
    }

    const [statRes, trackedNamesRes, trackedDiffRes, untrackedRes] = await Promise.all([
      runGit(record.path, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--stat', baseCommit]),
      runGit(record.path, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--name-only', '-z', baseCommit]),
      runGit(record.path, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', baseCommit]),
      runGit(record.path, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'])
    ]);

    const trackedFiles = parseNulPathList(trackedNamesRes.stdout);
    const untrackedFiles = parseNulPathList(untrackedRes.stdout);
    const changedSet = new Set([...trackedFiles, ...untrackedFiles]);

    const statParts = [];
    const baseStat = statRes.stdout.replace(/\r\n/g, '\n').trim();
    if (baseStat) statParts.push(baseStat);
    for (const relPath of untrackedFiles) {
      statParts.push(` ${relPath} | new file (untracked)`);
    }

    const diffParts = [];
    let currentBytes = 0;
    let truncated = false;

    const trackedDiff = trackedDiffRes.stdout.replace(/\r\n/g, '\n');
    if (trackedDiff) {
      const trackedBytes = Buffer.byteLength(trackedDiff, 'utf8');
      if (trackedBytes > MAX_DIFF_BYTES) {
        const sliced = truncateUtf8(trackedDiff, MAX_DIFF_BYTES);
        diffParts.push(sliced.text);
        currentBytes = Buffer.byteLength(sliced.text, 'utf8');
        truncated = true;
      } else {
        diffParts.push(trackedDiff);
        currentBytes = trackedBytes;
      }
    }

    for (const relPath of untrackedFiles) {
      if (currentBytes >= MAX_DIFF_BYTES) {
        truncated = true;
        break;
      }
      let fileDiff = '';
      try {
        const res = await runGit(record.path, [
          '-c', 'core.quotepath=false',
          'diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', relPath
        ]);
        fileDiff = res.stdout.replace(/\r\n/g, '\n');
      } catch (err) {
        // `git diff --no-index` exits with code 1 whenever files differ.
        if (err?.code === 1 && typeof err?.stdout === 'string') {
          fileDiff = err.stdout.replace(/\r\n/g, '\n');
        } else {
          continue;
        }
      }
      if (!fileDiff) continue;
      const sep = diffParts.length > 0 && !diffParts[diffParts.length - 1].endsWith('\n') ? '\n' : '';
      const candidate = `${sep}${fileDiff}`;
      const remaining = MAX_DIFF_BYTES - currentBytes;
      if (Buffer.byteLength(candidate, 'utf8') > remaining) {
        const sliced = truncateUtf8(candidate, remaining);
        if (sliced.text) diffParts.push(sliced.text);
        currentBytes = MAX_DIFF_BYTES;
        truncated = true;
        break;
      }
      diffParts.push(candidate);
      currentBytes += Buffer.byteLength(candidate, 'utf8');
    }

    const combinedDiff = diffParts.join('');
    const finalDiff = truncated
      ? { text: truncateUtf8(combinedDiff, MAX_DIFF_BYTES).text, truncated: true }
      : truncateUtf8(combinedDiff, MAX_DIFF_BYTES);

    return {
      id: record.id,
      branch: record.branch,
      baseCommit,
      stat: statParts.join('\n'),
      diff: finalDiff.text,
      changedFiles: [...changedSet],
      truncated: finalDiff.truncated
    };
  };

  /**
   * Commit dirty changes inside the worktree (if any), verify the base repo is clean,
   * and merge the worktree branch into the base repo's current branch with `--no-ff`.
   * On conflict, aborts cleanly and throws 409 `MERGE_CONFLICT` with `conflicts`.
   *
   * @param {string} id
   * @param {{ message?: string, deleteAfter?: boolean }} [options]
   */
  const mergeWorktree = async (id, { message, deleteAfter = false } = {}) => {
    const wtId = validateWorktreeId(id);

    return withLock(async () => {
      const manifest = readManifest();
      const idx = manifest.worktrees.findIndex((item) => item.id === wtId);
      if (idx === -1) {
        throw createWorktreeError(`Worktree not found: ${wtId}`, 404, 'WORKTREE_NOT_FOUND');
      }
      const record = manifest.worktrees[idx];
      if (!isExistingDirectory(record.repoRoot)) {
        throw createWorktreeError(`Base repository is missing: ${record.repoRoot}`, 404, 'REPO_MISSING');
      }
      if (!isExistingDirectory(record.path)) {
        throw createWorktreeError(`Worktree directory is missing: ${record.path}`, 404, 'WORKTREE_MISSING');
      }
      const safeBranch = validateBranchName(record.branch);

      // Ensure base repo working tree is completely clean before mutating either tree.
      const baseStatusRes = await runGit(record.repoRoot, [
        '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'
      ]);
      const baseStatus = parsePorcelainStatusZ(baseStatusRes.stdout);
      if (baseStatus.dirty || await hasMergeHead(record.repoRoot)) {
        throw createWorktreeError(
          'Base repository has uncommitted changes or an in-progress merge.',
          409,
          'DIRTY_BASE_REPO',
          { dirtyFiles: baseStatus.files }
        );
      }

      const targetBranchRes = await runGit(record.repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const targetBranch = targetBranchRes.stdout.trim();
      if (targetBranch === safeBranch) {
        throw createWorktreeError(
          `Cannot merge worktree branch "${safeBranch}" into itself.`,
          409,
          'MERGE_SAME_BRANCH'
        );
      }

      // Commit any uncommitted changes inside the isolated worktree first.
      const wtStatusRes = await runGit(record.path, [
        '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'
      ]);
      if (parsePorcelainStatusZ(wtStatusRes.stdout).dirty) {
        const wtCommitMsg = normalizeCommitMessage(
          message,
          `Q worktree: ${record.label || record.id}`
        );
        try {
          await runGit(record.path, ['add', '-A']);
          await runGit(record.path, ['commit', '-m', wtCommitMsg]);
        } catch (err) {
          throw createWorktreeError(
            `Failed to commit worktree changes: ${formatGitErrorDetail(err)}`,
            400,
            'WORKTREE_COMMIT_FAILED'
          );
        }
      }

      const mergeMsg = normalizeCommitMessage(
        message,
        `Merge worktree ${safeBranch}${record.label ? ` (${record.label})` : ''}`
      );

      try {
        await runGit(record.repoRoot, ['merge', '--no-ff', '-m', mergeMsg, safeBranch]);
      } catch (err) {
        let conflicts = [];
        try {
          const conflictRes = await runGit(record.repoRoot, [
            '-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U', '-z'
          ]);
          conflicts = parseNulPathList(conflictRes.stdout);
        } catch {
          conflicts = [];
        }

        const mergeInProgress = await hasMergeHead(record.repoRoot);
        if (mergeInProgress || conflicts.length > 0) {
          try {
            await runGit(record.repoRoot, ['merge', '--abort']);
          } catch (abortErr) {
            throw createWorktreeError(
              `Merge conflict in ${safeBranch} and abort failed: ${formatGitErrorDetail(abortErr)}`,
              500,
              'MERGE_ABORT_FAILED',
              { conflicts }
            );
          }
          throw createWorktreeError(
            `Merge conflict while merging ${safeBranch}${conflicts.length ? `: ${conflicts.join(', ')}` : ''}`,
            409,
            'MERGE_CONFLICT',
            { conflicts }
          );
        }

        throw createWorktreeError(
          `Failed to merge ${safeBranch}: ${formatGitErrorDetail(err)}`,
          409,
          'MERGE_FAILED'
        );
      }

      const mergeCommitRes = await runGit(record.repoRoot, ['rev-parse', 'HEAD']);
      const mergeCommit = mergeCommitRes.stdout.trim();

      if (deleteAfter) {
        await removeWorktreeAndBranch(record);
        manifest.worktrees.splice(idx, 1);
        writeManifest(manifest);
        return {
          id: record.id,
          branch: safeBranch,
          targetBranch,
          mergeCommit,
          deleted: true,
          status: 'deleted'
        };
      }

      manifest.worktrees[idx] = {
        ...record,
        status: 'merged',
        mergedAt: new Date().toISOString(),
        mergeCommit
      };
      writeManifest(manifest);

      return {
        id: record.id,
        branch: safeBranch,
        targetBranch,
        mergeCommit,
        deleted: false,
        status: 'merged'
      };
    });
  };

  /**
   * Safely remove an isolated worktree folder and delete its temporary branch, updating manifest cleanly.
   *
   * @param {string} id
   */
  const discardWorktree = async (id) => {
    const wtId = validateWorktreeId(id);

    return withLock(async () => {
      const manifest = readManifest();
      const idx = manifest.worktrees.findIndex((item) => item.id === wtId);
      if (idx === -1) {
        throw createWorktreeError(`Worktree not found: ${wtId}`, 404, 'WORKTREE_NOT_FOUND');
      }
      const record = manifest.worktrees[idx];
      await removeWorktreeAndBranch(record);
      manifest.worktrees.splice(idx, 1);
      writeManifest(manifest);

      return {
        id: record.id,
        branch: record.branch,
        removed: true,
        status: 'discarded'
      };
    });
  };

  return {
    createWorktree,
    listWorktrees,
    getWorktreeDiff,
    mergeWorktree,
    discardWorktree
  };
}
