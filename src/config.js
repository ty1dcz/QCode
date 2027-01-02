// 配置模块：统一读取 .env 文件，并为整个应用提供运行参数。
import { readFile } from 'node:fs/promises';

const DEFAULT_SYSTEM_PROMPT = [
  'You are a practical assistant.',
  'Use tools when they can provide a more accurate answer.',
  'When a tool is unavailable or fails, explain the limitation briefly and continue.'
].join(' ');

/**
 * 读取 .env 文件并填充未在 process.env 中设置的变量。
 * @returns {Promise<void>}
 */
async function loadEnvFile() {
  try {
    const text = await readFile('.env', 'utf8');
    for (const line of text.split(/\r?\n/)) {
      // 忽略空行和注释行，只处理类似 OPENAI_API_KEY=xxx 的内容。
      const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/);
      if (match && process.env[match[1]] === undefined) {
        process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

await loadEnvFile();

/**
 * @param {string | string[] | undefined} value
 * @returns {'all' | string[]}
 */
function parseEnabledToolPacks(value) {
  if (Array.isArray(value)) {
    const list = value.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
    if (!list.length || list.includes('all')) return 'all';
    return list;
  }
  const raw = String(value ?? 'all').trim().toLowerCase();
  if (!raw || raw === 'all') return 'all';
  const list = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (!list.length || list.includes('all')) return 'all';
  return list;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function parseNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * @param {unknown} value
 * @returns {'sqlite' | 'jsonl'}
 */
function parseSessionStore(value) {
  return String(value ?? 'sqlite').trim().toLowerCase() === 'jsonl' ? 'jsonl' : 'sqlite';
}

/**
 * @typedef {Object} AppConfig
 * @property {number} port
 * @property {string} openAiApiKey
 * @property {string} openAiBaseUrl
 * @property {string} openAiModel
 * @property {string} embeddingModel
 * @property {string} systemPrompt
 * @property {string} gitPath
 * @property {string} chromePath
 * @property {'sqlite' | 'jsonl'} sessionStore
 * @property {string} sqliteDbPath
 * @property {string} sessionDir
 * @property {string} outputDir
 * @property {'all' | string[]} enabledToolPacks
 * @property {number} maxToolRounds
 * @property {number} maxContextMessages
 * @property {number} keepRecentMessages
 * @property {string} workspaceRoot
 */

/**
 * 根据环境变量和可选覆盖项生成配置对象。
 * @param {Partial<AppConfig>} [overrides]
 * @returns {AppConfig}
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const base = {
    port: parseNumber(env.PORT, 3000),
    openAiApiKey: env.OPENAI_API_KEY || '',
    openAiBaseUrl: (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    openAiModel: env.OPENAI_MODEL || 'gpt-4o-mini',
    embeddingModel: String(env.EMBEDDING_MODEL || '').trim(),
    systemPrompt: env.AGENT_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT,
    gitPath: env.GIT_PATH || '',
    chromePath: env.CHROME_PATH || '',
    sessionStore: parseSessionStore(env.SESSION_STORE),
    sqliteDbPath: env.SQLITE_DB_PATH || '',
    sessionDir: env.SESSION_DIR || '.agent-sessions',
    outputDir: String(env.OUTPUT_DIR || 'outputs').trim() || 'outputs',
    enabledToolPacks: parseEnabledToolPacks(env.ENABLED_TOOL_PACKS),
    maxToolRounds: parseNumber(env.MAX_TOOL_ROUNDS, 0),
    maxContextMessages: parseNumber(env.MAX_CONTEXT_MESSAGES, 240),
    keepRecentMessages: parseNumber(env.KEEP_RECENT_MESSAGES, 60),
    contextWindowTokens: parseNumber(env.CONTEXT_WINDOW_TOKENS, 128000),
    compactTokenThreshold: parseNumber(env.COMPACT_TOKEN_THRESHOLD, 0),
    permissionMode: ['read-only', 'ask', 'auto'].includes(String(env.PERMISSION_MODE || '').trim().toLowerCase())
      ? String(env.PERMISSION_MODE).trim().toLowerCase()
      : 'auto',
    workspaceRoot: process.cwd()
  };

  const merged = { ...base, ...overrides };
  merged.port = parseNumber(merged.port, base.port);
  merged.openAiBaseUrl = String(merged.openAiBaseUrl || base.openAiBaseUrl).replace(/\/+$/, '');
  merged.embeddingModel = typeof merged.embeddingModel === 'string' ? merged.embeddingModel.trim() : '';
  merged.sessionStore = parseSessionStore(merged.sessionStore);
  merged.sqliteDbPath = typeof merged.sqliteDbPath === 'string' ? merged.sqliteDbPath.trim() : '';
  merged.outputDir = String(merged.outputDir || 'outputs').trim() || 'outputs';
  merged.enabledToolPacks = parseEnabledToolPacks(merged.enabledToolPacks);
  merged.maxToolRounds = parseNumber(merged.maxToolRounds, base.maxToolRounds);
  merged.maxContextMessages = parseNumber(merged.maxContextMessages, base.maxContextMessages);
  merged.keepRecentMessages = parseNumber(merged.keepRecentMessages, base.keepRecentMessages);
  merged.contextWindowTokens = parseNumber(merged.contextWindowTokens, base.contextWindowTokens);
  merged.compactTokenThreshold = parseNumber(merged.compactTokenThreshold, base.compactTokenThreshold);
  merged.permissionMode = ['read-only', 'ask', 'auto'].includes(String(merged.permissionMode || '').trim().toLowerCase())
    ? String(merged.permissionMode).trim().toLowerCase()
    : 'auto';

  return merged;
}

export const config = loadConfig();
export default config;
