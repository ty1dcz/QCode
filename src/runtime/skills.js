import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {Object} ParsedSkillFrontmatter
 * @property {string} name
 * @property {string} description
 * @property {string} body
 * @property {Record<string, string>} frontmatter
 */

/**
 * @typedef {Object} SkillInfo
 * @property {string} name
 * @property {string} description
 * @property {string} path
 * @property {string} dir
 * @property {string} body
 * @property {Record<string, string>} frontmatter
 */

const SKILL_FILENAME = 'SKILL.md';
const SKILL_DIR_CANDIDATES = ['skills', path.join('.pi', 'skills')];

/**
 * Strip an inline `# comment` from an unquoted YAML scalar value.
 * Only treats `#` as a comment starter when preceded by whitespace.
 * @param {string} raw
 * @returns {string}
 */
function stripInlineComment(raw) {
  const match = raw.match(/(^|\s)#/);
  if (!match) return raw.trim();
  const idx = match.index + match[1].length;
  return raw.slice(0, idx).trim();
}

/**
 * Parse a single-line YAML scalar (quoted or unquoted).
 * @param {string} raw
 * @returns {string}
 */
function parseInlineScalar(raw) {
  const value = raw.trim();
  if (!value) return '';

  if (value.startsWith('"')) {
    let result = '';
    let escaped = false;
    for (let i = 1; i < value.length; i++) {
      const ch = value[i];
      if (escaped) {
        if (ch === 'n') result += '\n';
        else if (ch === 'r') result += '\r';
        else if (ch === 't') result += '\t';
        else if (ch === '\\') result += '\\';
        else if (ch === '"') result += '"';
        else result += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        return result;
      }
      result += ch;
    }
    return result;
  }

  if (value.startsWith("'")) {
    let result = '';
    for (let i = 1; i < value.length; i++) {
      const ch = value[i];
      if (ch === "'") {
        if (value[i + 1] === "'") {
          result += "'";
          i++;
          continue;
        }
        return result;
      }
      result += ch;
    }
    return result;
  }

  return stripInlineComment(value);
}

/**
 * Parse a YAML folded (`>`, `>-`, `>+`) or literal (`|`, `|-`, `|+`) block scalar.
 * @param {string[]} lines
 * @param {number} startIndex
 * @param {'>' | '|'} style
 * @param {'-' | '+' | ''} chomp
 * @returns {{ value: string, nextIndex: number }}
 */
function parseBlockScalar(lines, startIndex, style, chomp) {
  /** @type {string[]} */
  const rawBlock = [];
  let blockIndent = -1;
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      rawBlock.push('');
      i++;
      continue;
    }

    const indent = line.length - line.trimStart().length;
    if (blockIndent === -1) {
      if (indent === 0) break;
      blockIndent = indent;
    } else if (indent < blockIndent) {
      break;
    }

    rawBlock.push(line.slice(blockIndent));
    i++;
  }

  // Separate trailing blank lines so chomping rules apply predictably.
  let trailingEmpty = 0;
  while (rawBlock.length > 0 && rawBlock[rawBlock.length - 1] === '') {
    rawBlock.pop();
    trailingEmpty++;
  }

  let value;
  if (style === '|') {
    value = rawBlock.join('\n');
  } else {
    // Folded scalar: join consecutive non-empty lines with a space; preserve paragraph breaks.
    /** @type {string[]} */
    const paragraphs = [];
    /** @type {string[]} */
    let current = [];
    for (const line of rawBlock) {
      if (line === '') {
        if (current.length > 0) {
          paragraphs.push(current.join(' ').trim());
          current = [];
        }
        paragraphs.push('');
      } else {
        current.push(line.trim());
      }
    }
    if (current.length > 0) {
      paragraphs.push(current.join(' ').trim());
    }
    value = paragraphs.join('\n');
  }

  if (chomp === '+') {
    value += '\n'.repeat(trailingEmpty);
  }

  return { value: chomp === '+' ? value : value.trim(), nextIndex: i };
}

/**
 * Parse YAML frontmatter from a `SKILL.md` markdown string.
 * Supports single-line key/value pairs, single/double-quoted strings,
 * and folded (`>`, `>-`, `>+`) or literal (`|`, `|-`, `|+`) block scalars.
 * Zero external dependencies.
 *
 * @param {string} markdown
 * @returns {ParsedSkillFrontmatter}
 */
export function parseSkillFrontmatter(markdown) {
  const source = String(markdown ?? '').replace(/^\uFEFF/, '');
  const normalized = source.replace(/\r\n/g, '\n');

  if (!normalized.startsWith('---')) {
    return {
      name: '',
      description: '',
      body: source.trim(),
      frontmatter: {}
    };
  }

  const lines = normalized.split('\n');
  if (lines[0].trim() !== '---') {
    return {
      name: '',
      description: '',
      body: source.trim(),
      frontmatter: {}
    };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '---' || trimmed === '...') {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      name: '',
      description: '',
      body: source.trim(),
      frontmatter: {}
    };
  }

  const headerLines = lines.slice(1, closingIndex);
  const body = lines.slice(closingIndex + 1).join('\n').trim();

  /** @type {Record<string, string>} */
  const frontmatter = {};
  let i = 0;
  while (i < headerLines.length) {
    const line = headerLines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      i++;
      continue;
    }

    const key = match[1].trim();
    const rawValue = match[2];
    const blockMatch = rawValue.trim().match(/^([>|])([-+])?$/);

    if (blockMatch) {
      const style = /** @type {'>' | '|'} */ (blockMatch[1]);
      const chomp = /** @type {'-' | '+' | ''} */ (blockMatch[2] || '');
      const parsed = parseBlockScalar(headerLines, i + 1, style, chomp);
      frontmatter[key] = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    if (rawValue.trim() === '') {
      // Allow plain indented continuation lines after `key:`.
      let lookahead = i + 1;
      /** @type {string[]} */
      const contLines = [];
      while (lookahead < headerLines.length) {
        const nextLine = headerLines[lookahead];
        if (nextLine.trim() === '') {
          contLines.push('');
          lookahead++;
          continue;
        }
        const indent = nextLine.length - nextLine.trimStart().length;
        if (indent === 0) break;
        contLines.push(nextLine.trim());
        lookahead++;
      }
      frontmatter[key] = contLines.join(' ').trim();
      i = lookahead;
      continue;
    }

    frontmatter[key] = parseInlineScalar(rawValue);
    i++;
  }

  return {
    name: typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '',
    description: typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '',
    body,
    frontmatter
  };
}

/**
 * Safely check whether a path is an existing directory.
 * @param {string} targetPath
 * @returns {boolean}
 */
function isDirectory(targetPath) {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Scan `<skillsDir>/<name>/SKILL.md` and return parsed valid skills.
 * Invalid, unreadable, or missing-name files are skipped gracefully.
 * @param {string} skillsDir
 * @param {Set<string>} seenFiles
 * @returns {SkillInfo[]}
 */
function scanSkillsDir(skillsDir, seenFiles) {
  if (!isDirectory(skillsDir)) return [];

  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  /** @type {SkillInfo[]} */
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

    const skillDir = path.join(skillsDir, entry.name);
    if (entry.isSymbolicLink() && !isDirectory(skillDir)) continue;

    const skillFile = path.join(skillDir, SKILL_FILENAME);
    if (!existsSync(skillFile)) continue;

    let canonical = skillFile;
    try {
      canonical = realpathSync(skillFile);
    } catch {
      // Fall back to joined path if realpath fails.
    }
    if (seenFiles.has(canonical)) continue;
    seenFiles.add(canonical);

    try {
      const stat = statSync(skillFile);
      if (!stat.isFile()) continue;

      const raw = readFileSync(skillFile, 'utf8');
      const parsed = parseSkillFrontmatter(raw);
      if (!parsed.name) continue;

      found.push({
        name: parsed.name,
        description: parsed.description,
        path: skillFile,
        dir: skillDir,
        body: parsed.body,
        frontmatter: parsed.frontmatter
      });
    } catch {
      // Skip unreadable skill files gracefully.
    }
  }

  return found;
}

/**
 * Discover pi-style skills by scanning `<dir>/skills/<name>/SKILL.md` and
 * `<dir>/.pi/skills/<name>/SKILL.md` walking upward from `workspaceRoot` to the git root,
 * plus any `extraDirs`.
 *
 * Precedence (later overrides earlier):
 *   `extraDirs` -> parent directories (root -> leaf) -> closer directories
 *   Within a single directory, `.pi/skills` overrides `skills`.
 *
 * @param {string} [workspaceRoot]
 * @param {Object} [options]
 * @param {string[]} [options.extraDirs]
 * @param {boolean} [options.stopAtGitRoot]
 * @returns {SkillInfo[]}
 */
export function discoverSkills(workspaceRoot, { extraDirs = [], stopAtGitRoot = true } = {}) {
  const startDir = path.resolve(workspaceRoot || process.cwd());
  /** @type {Map<string, SkillInfo>} */
  const byName = new Map();
  /** @type {Set<string>} */
  const seenFiles = new Set();

  // 1. Lowest priority: explicit extraDirs (supports both `<dir>/<name>/SKILL.md` and `<dir>/skills/<name>/SKILL.md`).
  if (Array.isArray(extraDirs)) {
    for (const rawDir of extraDirs) {
      if (!rawDir || typeof rawDir !== 'string') continue;
      const resolved = path.resolve(rawDir);
      const candidates = [
        resolved,
        path.join(resolved, 'skills'),
        path.join(resolved, '.pi', 'skills')
      ];
      for (const candidate of candidates) {
        for (const skill of scanSkillsDir(candidate, seenFiles)) {
          byName.set(skill.name, skill);
        }
      }
    }
  }

  // 2. Collect ancestor directories from leaf -> root, stopping at `.git` when enabled.
  /** @type {string[]} */
  const dirsLeafToRoot = [];
  let currentDir = startDir;
  while (true) {
    dirsLeafToRoot.push(currentDir);
    if (stopAtGitRoot && existsSync(path.join(currentDir, '.git'))) {
      break;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }

  // 3. Apply root -> leaf so closer directories override parent directories.
  dirsLeafToRoot.reverse();
  for (const dir of dirsLeafToRoot) {
    for (const relDir of SKILL_DIR_CANDIDATES) {
      const candidate = path.join(dir, relDir);
      for (const skill of scanSkillsDir(candidate, seenFiles)) {
        byName.set(skill.name, skill);
      }
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Format discovered skills into a concise pi-style prompt section so the agent
 * loads full skill instructions on demand without bloating the system prompt.
 *
 * @param {SkillInfo[]} skills
 * @returns {string}
 */
export function formatSkillsPromptSection(skills) {
  if (!Array.isArray(skills) || skills.length === 0) {
    return '';
  }

  const lines = skills.map((skill) => {
    const cleanDesc = String(skill.description || '').replace(/\s+/g, ' ').trim();
    if (cleanDesc) {
      return `- ${skill.name}: ${cleanDesc} (read ${skill.path})`;
    }
    return `- ${skill.name} (read ${skill.path})`;
  });

  return [
    '## Skills',
    'The following skills provide specialized instructions. When a task matches a skill, call `load_skill` (or read its `SKILL.md`) before proceeding.',
    '',
    ...lines
  ].join('\n');
}

/**
 * Create a pi-style ExtensionHost extension that advertises discovered skills
 * in a compact prompt section and registers a `load_skill` tool for on-demand loading.
 *
 * Can be plugged directly into `createTools({ extensions: [createSkillsExtension(...)] })`.
 *
 * @param {Object} [options]
 * @param {string} [options.workspaceRoot]
 * @param {string[]} [options.extraDirs]
 * @param {boolean} [options.stopAtGitRoot]
 * @returns {(api: { registerTool: Function, addPromptSection: Function, cwd?: string }) => void}
 */
export function createSkillsExtension({
  workspaceRoot,
  extraDirs = [],
  stopAtGitRoot = true
} = {}) {
  return (api) => {
    const root = workspaceRoot || api?.cwd || process.cwd();
    const skills = discoverSkills(root, { extraDirs, stopAtGitRoot });
    const skillsByName = new Map(skills.map((skill) => [skill.name, skill]));

    const promptSection = formatSkillsPromptSection(skills);
    if (promptSection && typeof api?.addPromptSection === 'function') {
      api.addPromptSection({
        id: 'skills',
        content: promptSection
      });
    }

    if (typeof api?.registerTool === 'function') {
      api.registerTool({
        name: 'load_skill',
        label: 'Load Skill',
        description: 'Load the full markdown instructions for a discovered skill by name.',
        promptSnippet: 'load_skill: Load full instructions for a skill listed in the Skills section.',
        parameters: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Exact name of the skill to load.'
            }
          },
          required: ['name'],
          additionalProperties: false
        },
        execute: async (args) => {
          const requestedName = String(args?.name ?? '').trim();
          if (!requestedName) {
            return {
              content: 'Skill name is required.',
              details: { code: 'INVALID_SKILL_NAME' },
              isError: true
            };
          }

          const skill = skillsByName.get(requestedName);
          if (!skill) {
            const available = [...skillsByName.keys()];
            const suffix = available.length > 0 ? available.join(', ') : 'none';
            return {
              content: `Unknown skill: "${requestedName}". Available skills: ${suffix}`,
              details: {
                code: 'UNKNOWN_SKILL',
                name: requestedName,
                availableSkills: available
              },
              isError: true
            };
          }

          // Re-read from disk so live edits to SKILL.md are reflected immediately.
          let body = skill.body;
          let description = skill.description;
          let name = skill.name;
          try {
            const fresh = parseSkillFrontmatter(readFileSync(skill.path, 'utf8'));
            body = fresh.body;
            if (fresh.description) description = fresh.description;
            if (fresh.name) name = fresh.name;
          } catch {
            // Fall back to discovered snapshot if file cannot be re-read.
          }

          return {
            content: `# Skill: ${name}\nSource: ${skill.path}\n\n${body}`,
            details: {
              name,
              description,
              path: skill.path,
              dir: skill.dir
            },
            isError: false
          };
        }
      });
    }
  };
}
