/**
 * Layer 3: Cross-session long-term memory formatting and ExtensionHost extension.
 */

export const MEMORY_CATEGORIES = Object.freeze([
  'preference',
  'user',
  'project',
  'cs_demo',
  'general'
]);

const DEFAULT_PROMPT_LIMIT = 20;
const DEFAULT_PROMPT_MAX_CHARS = 2000;
const MEMORY_BLOCK_REGEX = /<long_term_memory>\nSaved cross-session facts and user preferences\.[\s\S]*?<\/long_term_memory>/;
const MEMORY_BLOCK_STRIP_REGEX = /\n*<long_term_memory>\nSaved cross-session facts and user preferences\.[\s\S]*?<\/long_term_memory>\n*/g;

const PROMPT_HEADER_LINES = [
  '<long_term_memory>',
  'Saved cross-session facts and user preferences. Honor these preferences (such as SteamID, player name, BGM/engine style, and coding style) when relevant, and proactively call `memory_save` when the user shares lasting preferences or asks you to remember something.'
];
const PROMPT_FOOTER = '</long_term_memory>';

/**
 * Clamp a numeric limit into `[min, max]`, falling back to `fallback`.
 * @param {any} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampLimit(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

/**
 * Normalize a positive character budget, falling back when unset or invalid.
 * @param {any} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizeMaxChars(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.floor(num);
}

/**
 * Normalize optional string tags into a deduplicated trimmed string array.
 * @param {any} rawTags
 * @returns {string[]}
 */
function normalizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const tags = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

/**
 * Collapse whitespace and strip literal block tags so stored text cannot break `<long_term_memory>`.
 * @param {any} value
 * @returns {string}
 */
function sanitizeInlineText(value) {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim();
  let prev;
  do {
    prev = text;
    text = text.replace(/<\s*\/?\s*long_term_memory\b[^>]*>/gi, '');
  } while (text !== prev);
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Extract an array of memory records from a store response.
 * @param {any} raw
 * @returns {Array<Record<string, any>>}
 */
function extractMemoriesList(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.memories)) return raw.memories;
  return [];
}

/**
 * Format a single memory entry for tool output (`memory_search` / `memory_list`).
 * @param {Record<string, any>} memory
 * @returns {string}
 */
function formatMemoryToolLine(memory) {
  const category = sanitizeInlineText(memory?.category || 'general') || 'general';
  const id = sanitizeInlineText(memory?.id || '');
  const key = sanitizeInlineText(memory?.key || '');
  const content = sanitizeInlineText(memory?.content ?? memory?.text ?? memory?.value ?? '');
  const tags = normalizeTags(memory?.tags).map(sanitizeInlineText).filter(Boolean);

  const meta = [];
  if (id) meta.push(`id=${id}`);
  if (key) meta.push(`key=${key}`);
  const metaPart = meta.length > 0 ? ` (${meta.join(', ')})` : '';
  const tagsPart = tags.length > 0 ? ` [tags: ${tags.join(', ')}]` : '';

  return `- [${category}]${metaPart}: ${content}${tagsPart}`;
}

/**
 * Format a single memory entry concisely for the system prompt block.
 * @param {Record<string, any>} memory
 * @returns {string}
 */
function formatMemoryPromptLine(memory) {
  const category = sanitizeInlineText(memory?.category || 'general') || 'general';
  const key = sanitizeInlineText(memory?.key || '');
  const content = sanitizeInlineText(memory?.content ?? memory?.text ?? memory?.value ?? '');
  if (!content) return '';

  const tags = normalizeTags(memory?.tags).map(sanitizeInlineText).filter(Boolean);
  const keyPart = key ? ` (${key})` : '';
  const tagsPart = tags.length > 0 ? ` [tags: ${tags.join(', ')}]` : '';
  return `- [${category}]${keyPart}: ${content}${tagsPart}`;
}

/**
 * Render a list of memories into a bounded `<long_term_memory>` prompt block.
 * Returns `''` when there are no valid memory entries.
 * @param {Array<Record<string, any>>} memories
 * @param {number} maxChars
 * @returns {string}
 */
function renderMemoriesBlock(memories, maxChars) {
  const lines = [];
  for (const memory of memories) {
    const line = formatMemoryPromptLine(memory);
    if (line) lines.push(line);
  }
  if (lines.length === 0) return '';

  const budget = normalizeMaxChars(maxChars, DEFAULT_PROMPT_MAX_CHARS);
  const header = PROMPT_HEADER_LINES.join('\n');
  const envelopeLength = header.length + 1 + 1 + PROMPT_FOOTER.length;

  if (budget <= envelopeLength) {
    return '';
  }

  /** @type {string[]} */
  const included = [];
  let bodyLength = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextBodyLength = included.length === 0 ? line.length : bodyLength + 1 + line.length;
    const remainingCount = lines.length - (i + 1);
    const overflowNote = remainingCount > 0
      ? `\n- ... (+${remainingCount} more; use memory_search or memory_list)`
      : '';

    if (envelopeLength + nextBodyLength + overflowNote.length <= budget) {
      included.push(line);
      bodyLength = nextBodyLength;
      continue;
    }

    if (included.length === 0) {
      const available = budget - envelopeLength - (remainingCount > 0 ? overflowNote.length : 0);
      if (available > 1) {
        included.push(`${line.slice(0, available - 1).trimEnd()}…`);
      } else if (budget - envelopeLength > 0) {
        included.push(line.slice(0, budget - envelopeLength));
      }
      if (remainingCount > 0 && envelopeLength + included[0].length + overflowNote.length <= budget) {
        included.push(overflowNote.slice(1));
      }
    } else {
      const omittedCount = lines.length - included.length;
      const note = `- ... (+${omittedCount} more; use memory_search or memory_list)`;
      if (envelopeLength + bodyLength + 1 + note.length <= budget) {
        included.push(note);
      }
    }
    break;
  }

  if (included.length === 0) return '';
  return `${header}\n${included.join('\n')}\n${PROMPT_FOOTER}`;
}

/**
 * Insert, replace, or remove the `<long_term_memory>` block inside a system prompt string.
 * @param {any} systemPrompt
 * @param {string} section
 * @returns {string | undefined}
 */
function upsertMemoryBlock(systemPrompt, section) {
  if (typeof systemPrompt !== 'string') return undefined;
  if (MEMORY_BLOCK_REGEX.test(systemPrompt)) {
    if (section) {
      return systemPrompt.replace(MEMORY_BLOCK_REGEX, () => section);
    }
    return systemPrompt
      .replace(MEMORY_BLOCK_STRIP_REGEX, '\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  if (!section) return undefined;
  const trimmed = systemPrompt.trim();
  return trimmed ? `${trimmed}\n\n${section}` : section;
}

/**
 * Format saved long-term memories into a concise `<long_term_memory>` prompt section.
 * Returns `''` when `memoryStore` is unavailable or contains 0 memories.
 * Returns a string synchronously when `memoryStore.list` is synchronous, or a
 * `Promise<string>` when `memoryStore.list` returns a thenable.
 *
 * @param {{ list?: (options?: { limit?: number }) => any } | null | undefined} memoryStore
 * @param {{ limit?: number, maxChars?: number }} [options]
 * @returns {string | Promise<string>}
 */
export function formatMemoriesPromptSection(
  memoryStore,
  { limit = DEFAULT_PROMPT_LIMIT, maxChars = DEFAULT_PROMPT_MAX_CHARS } = {}
) {
  if (!memoryStore || typeof memoryStore.list !== 'function') {
    return '';
  }

  const safeLimit = clampLimit(limit, 1, 100, DEFAULT_PROMPT_LIMIT);
  const safeMaxChars = normalizeMaxChars(maxChars, DEFAULT_PROMPT_MAX_CHARS);

  try {
    const raw = memoryStore.list({ limit: safeLimit });
    if (raw && typeof raw.then === 'function') {
      return Promise.resolve(raw)
        .then((resolved) => renderMemoriesBlock(extractMemoriesList(resolved), safeMaxChars))
        .catch(() => '');
    }
    return renderMemoriesBlock(extractMemoriesList(raw), safeMaxChars);
  } catch {
    return '';
  }
}

/**
 * Normalize an unexpected tool execution error into the standard tool error result.
 * @param {string} prefix
 * @param {any} error
 * @param {string} fallbackCode
 */
function toErrorResult(prefix, error, fallbackCode) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: `${prefix}: ${message}`,
    details: {
      ok: false,
      code: error?.code || fallbackCode,
      error: message
    },
    isError: true
  };
}

/**
 * Build a standard unavailable-store tool error result.
 */
function storeUnavailableResult() {
  return {
    content: 'Memory store is not available.',
    details: { ok: false, code: 'MEMORY_STORE_UNAVAILABLE' },
    isError: true
  };
}

/**
 * Create a pi-style ExtensionHost extension providing cross-session long-term memory
 * tools (`memory_save`, `memory_search`, `memory_list`, `memory_delete`) and a
 * `<long_term_memory>` system prompt section kept fresh on `before_agent_start`.
 *
 * Compatible with `host.use(createMemoryExtension({ memoryStore, getSessionId }))`.
 *
 * @param {Object} [options]
 * @param {any} [options.memoryStore]
 * @param {(ctx?: any) => string | null | undefined} [options.getSessionId]
 * @returns {(api: { registerTool: Function, addPromptSection: Function, on?: Function, cwd?: string }) => void}
 */
export function createMemoryExtension({ memoryStore, getSessionId } = {}) {
  return (api) => {
    const initialSection = formatMemoriesPromptSection(memoryStore, {
      limit: DEFAULT_PROMPT_LIMIT,
      maxChars: DEFAULT_PROMPT_MAX_CHARS
    });

    if (typeof initialSection === 'string' && initialSection && typeof api?.addPromptSection === 'function') {
      api.addPromptSection({
        id: 'long_term_memory',
        content: initialSection
      });
    } else if (initialSection && typeof initialSection.then === 'function') {
      initialSection.catch(() => {});
    }

    if (typeof api?.on === 'function') {
      api.on('before_agent_start', async (payload) => {
        if (typeof payload?.systemPrompt !== 'string') return undefined;
        const freshSection = await formatMemoriesPromptSection(memoryStore, {
          limit: DEFAULT_PROMPT_LIMIT,
          maxChars: DEFAULT_PROMPT_MAX_CHARS
        });
        const nextSystemPrompt = upsertMemoryBlock(payload.systemPrompt, freshSection);
        if (nextSystemPrompt === undefined || nextSystemPrompt === payload.systemPrompt) {
          return undefined;
        }
        return { systemPrompt: nextSystemPrompt };
      });
    }

    if (typeof api?.registerTool !== 'function') {
      return;
    }

    api.registerTool({
      name: 'memory_save',
      label: 'Save Memory',
      description: 'Save or update a durable fact or user preference in cross-session long-term memory. Reusing an existing key updates that entry.',
      promptSnippet: 'memory_save: Save or update a durable fact or user preference across sessions.',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Optional stable key (e.g. "player_name", "steam_id", "coding_style") to update an existing memory.'
          },
          content: {
            type: 'string',
            description: 'Durable fact, preference, or note to remember across sessions.'
          },
          category: {
            type: 'string',
            enum: [...MEMORY_CATEGORIES],
            description: 'Optional category for the memory (defaults to "general").'
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of tags for search and organization.'
          }
        },
        required: ['content'],
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        if (!memoryStore || typeof memoryStore.save !== 'function') {
          return storeUnavailableResult();
        }

        const content = String(args?.content ?? '').trim();
        if (!content) {
          return {
            content: 'Memory content is required.',
            details: { ok: false, code: 'INVALID_CONTENT' },
            isError: true
          };
        }

        const key = typeof args?.key === 'string' && args.key.trim() ? args.key.trim() : undefined;
        const rawCategory = typeof args?.category === 'string' ? args.category.trim().toLowerCase() : '';
        const category = rawCategory || 'general';
        const tags = normalizeTags(args?.tags);
        const sourceSessionId = getSessionId?.(ctx) || null;

        try {
          const memory = await memoryStore.save({
            key,
            content,
            category,
            tags,
            sourceSessionId
          });
          const label = memory?.key ? `${memory.key}` : (memory?.id ?? 'memory');
          const savedCategory = memory?.category ?? category;
          const savedContent = memory?.content ?? content;
          return {
            content: `Saved memory ${label} [${savedCategory}]: ${savedContent}`,
            details: { ok: true, memory },
            isError: false
          };
        } catch (error) {
          return toErrorResult('Failed to save memory', error, 'MEMORY_SAVE_FAILED');
        }
      }
    });

    api.registerTool({
      name: 'memory_search',
      label: 'Search Memory',
      description: 'Search saved cross-session long-term memories by keyword or phrase, optionally filtered by category.',
      promptSnippet: 'memory_search: Search saved cross-session memories by keyword or phrase.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search query string.'
          },
          category: {
            type: 'string',
            description: 'Optional category filter (preference, user, project, cs_demo, general).'
          },
          limit: {
            type: 'number',
            minimum: 1,
            maximum: 50,
            description: 'Maximum number of results to return (1-50).'
          }
        },
        required: ['query'],
        additionalProperties: false
      },
      execute: async (args) => {
        if (!memoryStore || typeof memoryStore.search !== 'function') {
          return storeUnavailableResult();
        }

        const query = String(args?.query ?? '').trim();
        if (!query) {
          return {
            content: 'Search query is required.',
            details: { ok: false, code: 'INVALID_QUERY' },
            isError: true
          };
        }

        const rawCategory = typeof args?.category === 'string' ? args.category.trim().toLowerCase() : '';
        const category = rawCategory || undefined;
        const limit = clampLimit(args?.limit, 1, 50, 10);

        try {
          const raw = await memoryStore.search(query, { category, limit });
          const memories = extractMemoriesList(raw);
          const content = memories.length === 0
            ? `No memories matched "${query}".`
            : `Found ${memories.length} memor${memories.length === 1 ? 'y' : 'ies'}:\n${memories.map(formatMemoryToolLine).join('\n')}`;
          return {
            content,
            details: { count: memories.length, memories },
            isError: false
          };
        } catch (error) {
          return toErrorResult('Failed to search memories', error, 'MEMORY_SEARCH_FAILED');
        }
      }
    });

    api.registerTool({
      name: 'memory_list',
      label: 'List Memories',
      description: 'List saved cross-session long-term memories, optionally filtered by category.',
      promptSnippet: 'memory_list: List saved cross-session memories.',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            description: 'Optional category filter (preference, user, project, cs_demo, general).'
          },
          limit: {
            type: 'number',
            minimum: 1,
            maximum: 100,
            description: 'Maximum number of memories to return (1-100).'
          }
        },
        additionalProperties: false
      },
      execute: async (args) => {
        if (!memoryStore || typeof memoryStore.list !== 'function') {
          return storeUnavailableResult();
        }

        const rawCategory = typeof args?.category === 'string' ? args.category.trim().toLowerCase() : '';
        const category = rawCategory || undefined;
        const limit = clampLimit(args?.limit, 1, 100, 50);

        try {
          const raw = await memoryStore.list({ category, limit });
          const memories = extractMemoriesList(raw);
          const content = memories.length === 0
            ? (category ? `No saved memories in category "${category}".` : 'No saved memories yet.')
            : `Saved memories (${memories.length}):\n${memories.map(formatMemoryToolLine).join('\n')}`;
          return {
            content,
            details: { count: memories.length, memories },
            isError: false
          };
        } catch (error) {
          return toErrorResult('Failed to list memories', error, 'MEMORY_LIST_FAILED');
        }
      }
    });

    api.registerTool({
      name: 'memory_delete',
      label: 'Delete Memory',
      description: 'Delete a saved cross-session long-term memory by its id or key.',
      promptSnippet: 'memory_delete: Delete a saved memory by id or key.',
      parameters: {
        type: 'object',
        properties: {
          idOrKey: {
            type: 'string',
            description: 'The id or key of the memory to delete.'
          }
        },
        required: ['idOrKey'],
        additionalProperties: false
      },
      execute: async (args) => {
        if (!memoryStore || typeof memoryStore.remove !== 'function') {
          return storeUnavailableResult();
        }

        const idOrKey = String(args?.idOrKey ?? args?.id ?? args?.key ?? '').trim();
        if (!idOrKey) {
          return {
            content: 'Memory idOrKey is required.',
            details: { ok: false, code: 'INVALID_ID_OR_KEY' },
            isError: true
          };
        }

        try {
          const result = await memoryStore.remove(idOrKey);
          const removed =
            result === true ||
            (result !== null &&
              typeof result === 'object' &&
              result.removed !== false &&
              result.deleted !== false &&
              result.ok !== false);

          if (!removed) {
            return {
              content: `Memory not found: "${idOrKey}".`,
              details: { ok: false, removed: false, idOrKey, code: 'MEMORY_NOT_FOUND' },
              isError: true
            };
          }

          return {
            content: `Deleted memory "${idOrKey}".`,
            details: { ok: true, removed: true, idOrKey, result },
            isError: false
          };
        } catch (error) {
          return toErrorResult('Failed to delete memory', error, 'MEMORY_DELETE_FAILED');
        }
      }
    });
  };
}
