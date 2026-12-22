import { access, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const CONTEXT_CANDIDATES = ['AGENTS.md', path.join('.pi', 'AGENTS.md')];

/**
 * @typedef {Object} ContextFile
 * @property {string} path
 * @property {string} dir
 * @property {string} content
 */

/**
 * Check whether a path exists on disk.
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function sameFsPath(a, b) {
  let ra = path.resolve(String(a || ''));
  let rb = path.resolve(String(b || ''));
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:$/.test(ra)) ra = `${ra}\\`;
    else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(ra)) ra = ra.slice(4);
    if (/^\\\\\?\\[a-zA-Z]:$/.test(rb)) rb = `${rb}\\`;
    else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(rb)) rb = rb.slice(4);
    if (/^[a-zA-Z]:$/.test(ra)) ra = `${ra}\\`;
    if (/^[a-zA-Z]:$/.test(rb)) rb = `${rb}\\`;
    return ra.toLowerCase() === rb.toLowerCase();
  }
  return ra === rb;
}

/**
 * Discover `AGENTS.md` and `.pi/AGENTS.md` files walking upward from `workspaceRoot`.
 * Results are deduplicated and ordered from root -> leaf so more specific instructions
 * appear later and override broader ones.
 * @param {string} workspaceRoot
 * @param {Object} [options]
 * @param {boolean} [options.stopAtGitRoot]
 * @param {string} [options.stopAtDir]
 * @returns {Promise<Array<ContextFile>>}
 */
export async function loadContextFiles(workspaceRoot, { stopAtGitRoot = true, stopAtDir } = {}) {
  const startDir = path.resolve(workspaceRoot || process.cwd());
  const stopBoundary = stopAtDir ? path.resolve(stopAtDir) : null;
  /** @type {Array<Array<ContextFile>>} */
  const levels = [];
  const seenPaths = new Set();

  let currentDir = startDir;
  while (true) {
    /** @type {Array<ContextFile>} */
    const levelFiles = [];
    for (const relName of CONTEXT_CANDIDATES) {
      const candidate = path.join(currentDir, relName);
      if (!(await pathExists(candidate))) continue;

      let canonical = candidate;
      try {
        canonical = await realpath(candidate);
      } catch {
        // Fall back to joined path if realpath fails.
      }
      if (seenPaths.has(canonical)) continue;
      seenPaths.add(canonical);

      try {
        const content = (await readFile(candidate, 'utf8')).trim();
        if (content) {
          levelFiles.push({
            path: candidate,
            dir: currentDir,
            content
          });
        }
      } catch {
        // Ignore unreadable instruction files.
      }
    }

    if (levelFiles.length) {
      levels.push(levelFiles);
    }

    if (stopBoundary && sameFsPath(currentDir, stopBoundary)) {
      break;
    }

    if (stopAtGitRoot && (await pathExists(path.join(currentDir, '.git')))) {
      break;
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }

  // Reverse directories so output is ordered root -> leaf while keeping AGENTS.md before .pi/AGENTS.md.
  levels.reverse();
  return levels.flat();
}

/**
 * Format a single tool into a concise one-line summary for the system prompt.
 * @param {Object} tool
 * @returns {string}
 */
function formatToolSummary(tool) {
  const name = tool?.name || 'unknown';
  const rawDesc = tool?.promptSnippet || tool?.description || '';
  const firstLine = String(rawDesc).split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  const short = firstLine.length > 140 ? `${firstLine.slice(0, 139).trimEnd()}…` : firstLine;
  return short ? `- ${name}: ${short}` : `- ${name}`;
}

/**
 * Assemble a structured system prompt combining base prompt, workspace context,
 * active tool summaries, optional extra sections, and discovered `AGENTS.md` instructions.
 * @param {Object} [options]
 * @param {string} [options.basePrompt]
 * @param {Array<ContextFile>} [options.contextFiles]
 * @param {Array<Object>} [options.tools]
 * @param {string} [options.cwd]
 * @param {Array<string | { title?: string, content: string }>} [options.extraSections]
 * @returns {string}
 */
export function assembleSystemPrompt({
  basePrompt = '',
  contextFiles = [],
  tools = [],
  cwd = '',
  extraSections = []
} = {}) {
  const sections = [];

  if (basePrompt && String(basePrompt).trim()) {
    sections.push(String(basePrompt).trim());
  }

  if (cwd) {
    sections.push(`## Workspace Context\n- Current working directory: ${cwd}`);
  }

  if (Array.isArray(tools) && tools.length > 0) {
    const toolLines = tools.map(formatToolSummary);
    sections.push(`## Active Tools\n${toolLines.join('\n')}`);
  }

  if (Array.isArray(extraSections) && extraSections.length > 0) {
    for (const section of extraSections) {
      if (!section) continue;
      if (typeof section === 'string') {
        const trimmed = section.trim();
        if (trimmed) sections.push(trimmed);
      } else if (typeof section === 'object' && section.content) {
        const content = String(section.content).trim();
        if (!content) continue;
        const heading = section.title ? `## ${String(section.title).trim()}\n` : '';
        sections.push(`${heading}${content}`);
      }
    }
  }

  if (Array.isArray(contextFiles) && contextFiles.length > 0) {
    const header = '## Project Instructions (AGENTS.md)\nMore specific directories listed later override earlier ones.';
    const blocks = contextFiles.map((file) => {
      const displayPath = cwd ? path.relative(cwd, file.path) || file.path : file.path;
      return `### ${displayPath}\n${file.content.trim()}`;
    });
    sections.push(`${header}\n\n${blocks.join('\n\n')}`);
  }

  return sections.join('\n\n');
}
