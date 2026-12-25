/**
 * Layer 3: Tool registry and lightweight pi-style extension host.
 */

/**
 * @typedef {Object} NormalizedToolResult
 * @property {string} content
 * @property {any} details
 * @property {boolean} isError
 */

/**
 * @typedef {Object} ToolContext
 * @property {AbortSignal} [signal]
 * @property {(update: any) => void} [onUpdate]
 * @property {string} [cwd]
 */

/**
 * @typedef {Object} ToolDefinition
 * @property {string} name
 * @property {string} [label]
 * @property {string} description
 * @property {string} [promptSnippet]
 * @property {boolean} [parallelSafe]
 * @property {Record<string, any>} [parameters]
 * @property {(args: any, ctx: ToolContext) => any} execute
 */

const NORMALIZED_KEYS = new Set(['content', 'details', 'isError']);

/**
 * Safely serialize any value into JSON text.
 * @param {any} value
 * @returns {string}
 */
function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Extract plain text from pi-style content block arrays when applicable.
 * @param {any} content
 * @returns {string | null}
 */
function extractBlockText(content) {
  if (!Array.isArray(content)) return null;
  if (!content.every((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')) {
    return null;
  }
  return content.map((block) => block.text).join('\n');
}

/**
 * Normalize an arbitrary tool return value into `{ content, details, isError }`.
 * Preserves already-normalized `{ content, details?, isError? }` objects while
 * wrapping raw strings and structured domain objects (e.g. `{ filePath, bytes, content }`).
 *
 * @param {any} raw
 * @returns {NormalizedToolResult}
 */
export function normalizeToolResult(raw) {
  if (raw === null || raw === undefined) {
    return { content: '', details: null, isError: false };
  }

  if (typeof raw === 'string') {
    return { content: raw, details: null, isError: false };
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { content: String(raw), details: raw, isError: false };
  }

  const keys = Object.keys(raw);
  const onlyNormalizedKeys = keys.length > 0 && keys.every((key) => NORMALIZED_KEYS.has(key));
  const hasExplicitFlag = typeof raw.isError === 'boolean' && 'content' in raw;

  if (onlyNormalizedKeys && 'content' in raw) {
    const blockText = extractBlockText(raw.content);
    const content = typeof raw.content === 'string'
      ? raw.content
      : blockText !== null
        ? blockText
        : safeStringify(raw.content);
    return {
      content,
      details: raw.details !== undefined ? raw.details : null,
      isError: Boolean(raw.isError)
    };
  }

  if (hasExplicitFlag) {
    const blockText = extractBlockText(raw.content);
    const content = typeof raw.content === 'string'
      ? raw.content
      : blockText !== null
        ? blockText
        : safeStringify(raw.content);
    return {
      content,
      details: raw.details !== undefined ? raw.details : raw,
      isError: raw.isError
    };
  }

  return {
    content: safeStringify(raw),
    details: raw,
    isError: false
  };
}

/**
 * Registry of executable tools using pi-compatible definitions.
 */
export class ToolRegistry {
  constructor() {
    /** @type {Map<string, Required<Pick<ToolDefinition, 'name' | 'label' | 'description' | 'parameters' | 'execute'>> & Pick<ToolDefinition, 'promptSnippet'>>} */
    this.tools = new Map();
  }

  /**
   * Register or replace a tool definition.
   * @param {ToolDefinition} tool
   * @returns {this}
   */
  register(tool) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim() || typeof tool.execute !== 'function') {
      throw new Error('A tool needs a non-empty name and an execute function.');
    }
    const name = tool.name.trim();
    this.tools.set(name, {
      name,
      label: typeof tool.label === 'string' && tool.label.trim() ? tool.label.trim() : name,
      description: typeof tool.description === 'string' ? tool.description : '',
      promptSnippet: typeof tool.promptSnippet === 'string' ? tool.promptSnippet : undefined,
      ...(typeof tool.parallelSafe === 'boolean' ? { parallelSafe: tool.parallelSafe } : {}),
      parameters: tool.parameters || { type: 'object', properties: {} },
      execute: tool.execute
    });
    return this;
  }

  /**
   * Unregister a tool by name.
   * @param {string} name
   * @returns {boolean}
   */
  unregister(name) {
    return this.tools.delete(name);
  }

  /**
   * Retrieve a tool definition by name.
   * @param {string} name
   */
  get(name) {
    return this.tools.get(name);
  }

  /**
   * Check whether a tool is registered.
   * @param {string} name
   * @returns {boolean}
   */
  has(name) {
    return this.tools.has(name);
  }

  /**
   * List all registered tools.
   */
  list() {
    return [...this.tools.values()];
  }

  /**
   * Return concise prompt snippets describing active tools.
   * @returns {string[]}
   */
  getPromptSnippets() {
    return this.list().map((tool) => (
      tool.promptSnippet && tool.promptSnippet.trim()
        ? tool.promptSnippet.trim()
        : `${tool.name}: ${tool.description}`
    ));
  }

  /**
   * Return OpenAI Chat Completions tool definitions array.
   */
  getSchemas() {
    return this.list().map(({ name, description, parameters }) => ({
      type: 'function',
      function: { name, description, parameters }
    }));
  }

  /**
   * Backward-compatible alias for `getSchemas()`.
   */
  definitions() {
    return this.getSchemas();
  }

  /**
   * Execute a registered tool by name. Never throws; errors are normalized with `isError: true`.
   * @param {string} name
   * @param {any} [args]
   * @param {ToolContext} [ctx]
   * @returns {Promise<NormalizedToolResult>}
   */
  async execute(name, args = {}, ctx = {}) {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        content: `Unknown tool: ${name}`,
        details: { toolName: name, code: 'UNKNOWN_TOOL' },
        isError: true
      };
    }

    try {
      const raw = await tool.execute(args ?? {}, ctx ?? {});
      return normalizeToolResult(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: message,
        details: {
          error: message,
          name: error instanceof Error ? error.name : 'Error',
          code: error?.code
        },
        isError: true
      };
    }
  }
}

/**
 * Lightweight pi-style extension host managing lifecycle hooks, prompt sections, and tool registration.
 * Supported lifecycle events: `session_start`, `before_agent_start`, `tool_call`, `tool_result`, `session_compact`.
 */
export class ExtensionHost {
  /**
   * @param {{ registry?: ToolRegistry, cwd?: string }} [options]
   */
  constructor({ registry = new ToolRegistry(), cwd = process.cwd() } = {}) {
    this.registry = registry;
    this.cwd = cwd;
    /** @type {Map<string, Set<(payload: any) => any>>} */
    this.hooks = new Map();
    /** @type {Array<{ id?: string, title?: string, content: string }>} */
    this.promptSections = [];
  }

  /**
   * Subscribe a listener to a lifecycle hook.
   * @param {string} eventName
   * @param {(payload: any) => any} handler
   * @returns {() => void}
   */
  on(eventName, handler) {
    if (!eventName || typeof handler !== 'function') {
      throw new Error('Extension hook requires an eventName and handler function.');
    }
    if (!this.hooks.has(eventName)) {
      this.hooks.set(eventName, new Set());
    }
    const set = this.hooks.get(eventName);
    set.add(handler);
    return () => set.delete(handler);
  }

  /**
   * Register an additional prompt section contributed by an extension.
   * @param {string | { id?: string, title?: string, content: string }} section
   * @returns {this}
   */
  addPromptSection(section) {
    if (typeof section === 'string') {
      if (section.trim()) this.promptSections.push({ content: section.trim() });
    } else if (section && typeof section.content === 'string' && section.content.trim()) {
      this.promptSections.push({
        id: section.id,
        title: section.title,
        content: section.content.trim()
      });
    }
    return this;
  }

  /**
   * Return all prompt sections registered by extensions.
   * @returns {Array<{ id?: string, title?: string, content: string }>}
   */
  getPromptSections() {
    return [...this.promptSections];
  }

  /**
   * Load an extension factory function receiving `{ registerTool, on, addPromptSection, cwd }`.
   * @param {(api: { registerTool: (tool: ToolDefinition) => ToolRegistry, on: (eventName: string, handler: (payload: any) => any) => () => void, addPromptSection: (section: any) => ExtensionHost, cwd: string }) => void} extensionFn
   * @returns {this}
   */
  use(extensionFn) {
    if (typeof extensionFn !== 'function') {
      throw new Error('Extension must be a function.');
    }
    const api = {
      registerTool: (tool) => this.registry.register(tool),
      on: (eventName, handler) => this.on(eventName, handler),
      addPromptSection: (section) => this.addPromptSection(section),
      cwd: this.cwd
    };
    extensionFn(api);
    return this;
  }

  /**
   * Emit a lifecycle hook sequentially. Handlers returning a plain object merge into the returned payload.
   * @param {string} eventName
   * @param {Record<string, any>} [payload]
   * @returns {Promise<Record<string, any>>}
   */
  async emitHook(eventName, payload = {}) {
    const handlers = this.hooks.get(eventName);
    let current = payload && typeof payload === 'object' ? { ...payload } : { value: payload };
    if (!handlers || handlers.size === 0) return current;

    for (const handler of handlers) {
      const result = await handler(current);
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        current = { ...current, ...result };
      }
    }
    return current;
  }
}
