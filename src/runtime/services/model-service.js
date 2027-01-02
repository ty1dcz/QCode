// Layer 3 service: model connection, provider profiles, role routing, local discovery, usage & fallback chain.
import { ModelClient, discoverLocalModels as discoverLocalModelsImpl } from '../../ai/model-client.js';
import { sealSecret, openSecret } from '../secret-box.js';
import {
  VALID_THINKING_LEVELS,
  VALID_API_PROTOCOLS,
  META_MODEL_SETTINGS_KEY,
  META_MODEL_PROFILES_KEY,
  normalizeBaseUrl,
  normalizeOptionalApiProtocol,
  urlOriginKey,
  maskApiKey,
  sanitizeProfilePublic,
  parsePersistedModelProfiles,
  buildModelProfileRecord,
  probeModelConnection
} from '../runtime-settings.js';

/**
 * Create the model management service bound to an `AgentRuntime` instance.
 * Mutates and reads runtime state directly on `rt` to preserve full backward compatibility.
 * @param {Record<string, any>} rt
 */
export function createModelService(rt) {
  const invoke = (name, ...args) => (
    typeof rt?.[name] === 'function' ? rt[name](...args) : service[name](...args)
  );
  const ensureInitialized = async () => {
    if (typeof rt?._ensureInitialized === 'function') {
      await rt._ensureInitialized();
    }
  };

  const service = {
    /**
     * Apply model connection settings live to `rt.config` and `rt.model`.
     * @param {{ baseUrl?: string, model?: string, thinkingLevel?: string, apiKey?: string, apiProtocol?: string }} [opts]
     */
    _applyModelConnection({ baseUrl, model, thinkingLevel, apiKey, apiProtocol } = {}) {
      if (baseUrl !== undefined) {
        const normalized = normalizeBaseUrl(baseUrl);
        rt.config.openAiBaseUrl = normalized;
        if (typeof rt.model?.setBaseUrl === 'function') {
          rt.model.setBaseUrl(normalized);
        }
      }
      if (model !== undefined) {
        const nextModel = String(model ?? '').trim();
        if (!nextModel) {
          const err = new Error('Model name must not be empty.');
          err.code = 'INVALID_MODEL';
          err.statusCode = 400;
          throw err;
        }
        rt.config.openAiModel = nextModel;
        rt._customModels.add(nextModel);
        if (typeof rt.model?.setModel === 'function') {
          rt.model.setModel(nextModel);
        }
      }
      if (thinkingLevel !== undefined) {
        const nextLevel = String(thinkingLevel ?? '').trim().toLowerCase();
        if (!VALID_THINKING_LEVELS.has(nextLevel)) {
          const err = new Error(`Invalid thinkingLevel: ${thinkingLevel}. Must be one of ${[...VALID_THINKING_LEVELS].join(', ')}.`);
          err.code = 'INVALID_THINKING_LEVEL';
          err.statusCode = 400;
          throw err;
        }
        rt.thinkingLevel = nextLevel;
        if (typeof rt.model?.setReasoningEffort === 'function') {
          rt.model.setReasoningEffort(nextLevel);
        }
      }
      if (apiKey !== undefined) {
        const nextKey = String(apiKey ?? '').trim();
        rt.config.openAiApiKey = nextKey;
        if (typeof rt.model?.setApiKey === 'function') {
          rt.model.setApiKey(nextKey);
        }
      }
      if (apiProtocol !== undefined) {
        if (!VALID_API_PROTOCOLS.has(apiProtocol)) {
          const err = new Error('apiProtocol must be "chat_completions", "responses", "anthropic_messages", or "gemini_native".');
          err.code = 'INVALID_API_PROTOCOL_SETTING';
          err.statusCode = 400;
          throw err;
        }
        rt._apiProtocol = apiProtocol;
      }
      if (rt.model && typeof rt.model === 'object' && ('apiProtocol' in rt.model || apiProtocol !== undefined)) {
        rt.model.apiProtocol = rt._apiProtocol;
      }
    },

    /**
     * Restore persisted model profiles and active connection settings from SQLite meta storage.
     */
    _loadPersistedModelState() {
      const savedProfiles = rt._readMetaJson(META_MODEL_PROFILES_KEY, []);
      rt._modelProfiles = parsePersistedModelProfiles(savedProfiles);

      const saved = rt._readMetaJson(META_MODEL_SETTINGS_KEY, null);
      if (!saved || typeof saved !== 'object') return;
      if (Array.isArray(saved.customModels)) {
        for (const m of saved.customModels) {
          if (typeof m === 'string' && m.trim()) rt._customModels.add(m.trim());
        }
      }
      if (typeof saved.activeProfileId === 'string' && rt._modelProfiles.some((p) => p.id === saved.activeProfileId)) {
        rt._activeProfileId = saved.activeProfileId;
      }

      try {
        const patch = {};
        if (typeof saved.baseUrl === 'string' && saved.baseUrl.trim()) patch.baseUrl = saved.baseUrl;
        if (typeof saved.model === 'string' && saved.model.trim()) patch.model = saved.model;
        if (typeof saved.thinkingLevel === 'string' && VALID_THINKING_LEVELS.has(saved.thinkingLevel)) {
          patch.thinkingLevel = saved.thinkingLevel;
        }
        if (saved.hasCustomApiKey && typeof saved.apiKey === 'string') {
          patch.apiKey = openSecret(saved.apiKey);
        } else if (patch.baseUrl && urlOriginKey(patch.baseUrl) !== urlOriginKey(rt._envBaseUrl)) {
          const activeProfile = rt._activeProfileId
            ? rt._modelProfiles.find((p) => p.id === rt._activeProfileId)
            : null;
          patch.apiKey = activeProfile?.apiKey || '';
        }
        if (Object.keys(patch).length > 0) {
          invoke('_applyModelConnection', patch);
        }
      } catch (err) {
        console.warn(`[runtime] Failed to restore persisted model settings: ${err?.message || err}`);
      }
    },

    /**
     * Persist active model settings into SQLite meta storage (sealing custom API keys).
     */
    _persistModelSettings() {
      const usesCustomKey = rt.config.openAiApiKey !== rt._envApiKey;
      rt._writeMetaJson(META_MODEL_SETTINGS_KEY, {
        baseUrl: rt.config.openAiBaseUrl,
        model: rt.config.openAiModel,
        thinkingLevel: rt.thinkingLevel,
        hasCustomApiKey: usesCustomKey,
        ...(usesCustomKey ? { apiKey: sealSecret(rt.config.openAiApiKey) } : {}),
        activeProfileId: rt._activeProfileId,
        customModels: [...rt._customModels].slice(-50),
        updatedAt: new Date().toISOString(),
      });
    },

    /**
     * Persist saved provider profiles into SQLite meta storage (sealing API keys).
     */
    _persistModelProfiles() {
      rt._writeMetaJson(
        META_MODEL_PROFILES_KEY,
        rt._modelProfiles.map((p) => ({
          ...p,
          apiKey: sealSecret(p.apiKey),
        }))
      );
    },

    /**
     * Return current model, endpoint, thinking-level settings, and saved provider profiles.
     * Never exposes raw API keys over HTTP.
     */
    getModelSettings() {
      const envModels = String(process.env.OPENAI_MODELS || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const availableModels = [];
      for (const candidate of [
        rt.config.openAiModel,
        ...rt._modelProfiles.map((p) => p.model),
        ...envModels,
        ...rt._customModels,
      ]) {
        const trimmed = String(candidate || '').trim();
        if (trimmed && !availableModels.includes(trimmed)) {
          availableModels.push(trimmed);
        }
      }
      const activeKey = rt.config.openAiApiKey || '';
      const modelMeta = rt.usageTracker.getModelMeta(rt.config.openAiModel);
      return {
        model: rt.config.openAiModel,
        contextWindowTokens: modelMeta.contextWindowTokens,
        availableModels,
        thinkingLevel: rt.thinkingLevel,
        apiProtocol: rt._apiProtocol || 'chat_completions',
        baseUrl: rt.config.openAiBaseUrl,
        hasApiKey: Boolean(activeKey),
        apiKeyMasked: maskApiKey(activeKey),
        activeProfileId: rt._activeProfileId,
        profiles: rt._modelProfiles.map(sanitizeProfilePublic),
        modelMeta,
        modelsMeta: rt.usageTracker.listModelMeta(),
      };
    },

    /**
     * Update active model, Base URL, API Key, and/or thinking intensity level live and persist in SQLite.
     * When switching to a different origin without specifying `apiKey`, does NOT silently leak the old key
     * unless `useCurrentKey: true` is explicitly passed.
     */
    updateModelSettings(patch = {}) {
      const nextPatch = {};
      const prevOrigin = urlOriginKey(rt.config.openAiBaseUrl);
      let originChanged = false;

      if (patch.baseUrl !== undefined) {
        nextPatch.baseUrl = normalizeBaseUrl(patch.baseUrl);
        originChanged = urlOriginKey(nextPatch.baseUrl) !== prevOrigin;
      }
      if (patch.model !== undefined) {
        if (typeof patch.model !== 'string' || !patch.model.trim()) {
          const err = new Error('Model name must be a non-empty string.');
          err.code = 'INVALID_MODEL';
          err.statusCode = 400;
          throw err;
        }
        nextPatch.model = patch.model.trim();
      }
      if (patch.thinkingLevel !== undefined) {
        const nextLevel = typeof patch.thinkingLevel === 'string'
          ? patch.thinkingLevel.trim().toLowerCase()
          : '';
        if (!VALID_THINKING_LEVELS.has(nextLevel)) {
          const err = new Error(`Invalid thinkingLevel: ${patch.thinkingLevel}. Must be one of ${[...VALID_THINKING_LEVELS].join(', ')}.`);
          err.code = 'INVALID_THINKING_LEVEL';
          err.statusCode = 400;
          throw err;
        }
        nextPatch.thinkingLevel = nextLevel;
      }
      let protocolChanged = false;
      if (patch.apiProtocol !== undefined && patch.apiProtocol !== null && String(patch.apiProtocol).trim() !== '') {
        const nextProto = normalizeOptionalApiProtocol(patch.apiProtocol);
        if (nextProto) {
          nextPatch.apiProtocol = nextProto;
          protocolChanged = nextProto !== rt._apiProtocol;
        }
      }

      if (patch.clearApiKey === true) {
        nextPatch.apiKey = '';
      } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
        nextPatch.apiKey = patch.apiKey.trim();
      } else if (originChanged && !patch.useCurrentKey) {
        nextPatch.apiKey = urlOriginKey(nextPatch.baseUrl) === urlOriginKey(rt._envBaseUrl)
          ? rt._envApiKey
          : '';
      }

      if (originChanged || nextPatch.model !== undefined) {
        const matching = rt._modelProfiles.find(
          (p) =>
            urlOriginKey(p.baseUrl) === urlOriginKey(nextPatch.baseUrl ?? rt.config.openAiBaseUrl) &&
            p.model === (nextPatch.model ?? rt.config.openAiModel)
        );
        rt._activeProfileId = matching ? matching.id : null;
      }

      invoke('_applyModelConnection', nextPatch);
      invoke('_persistModelSettings');
      if (protocolChanged && typeof rt._persistRuntimeSettings === 'function') {
        rt._persistRuntimeSettings();
      }
      return invoke('getModelSettings');
    },

    /**
     * Save (create or update) a named Base URL + Model + optional API Key profile.
     */
    saveModelProfile(input = {}) {
      const existingIdx = input.id ? rt._modelProfiles.findIndex((p) => p.id === String(input.id)) : -1;
      const prev = existingIdx >= 0 ? rt._modelProfiles[existingIdx] : null;
      const profile = buildModelProfileRecord({
        input,
        existingProfile: prev,
        currentBaseUrl: rt.config.openAiBaseUrl,
        currentApiKey: rt.config.openAiApiKey,
        envBaseUrl: rt._envBaseUrl,
        envApiKey: rt._envApiKey
      });

      if (existingIdx >= 0) {
        rt._modelProfiles[existingIdx] = profile;
      } else {
        rt._modelProfiles.unshift(profile);
      }
      rt._customModels.add(profile.model);
      invoke('_persistModelProfiles');

      if (input.activate === true) {
        rt._activeProfileId = profile.id;
        const connPatch = {
          baseUrl: profile.baseUrl,
          model: profile.model,
          apiKey: profile.apiKey,
          ...(profile.apiProtocol ? { apiProtocol: profile.apiProtocol } : {})
        };
        invoke('_applyModelConnection', connPatch);
        invoke('_persistModelSettings');
        if (profile.apiProtocol && typeof rt._persistRuntimeSettings === 'function') {
          rt._persistRuntimeSettings();
        }
      }

      return {
        profile: sanitizeProfilePublic(profile),
        ...invoke('getModelSettings'),
      };
    },

    /**
     * Activate a saved profile by ID.
     */
    activateModelProfile(id) {
      const profile = rt._modelProfiles.find((p) => p.id === String(id || ''));
      if (!profile) {
        const err = new Error('Model profile not found');
        err.statusCode = 404;
        throw err;
      }
      const effectiveKey = profile.apiKey
        ? profile.apiKey
        : (urlOriginKey(profile.baseUrl) === urlOriginKey(rt._envBaseUrl) ? rt._envApiKey : '');
      rt._activeProfileId = profile.id;
      invoke('_applyModelConnection', {
        baseUrl: profile.baseUrl,
        model: profile.model,
        apiKey: effectiveKey,
        ...(profile.apiProtocol ? { apiProtocol: profile.apiProtocol } : {})
      });
      invoke('_persistModelSettings');
      if (profile.apiProtocol && typeof rt._persistRuntimeSettings === 'function') {
        rt._persistRuntimeSettings();
      }
      return invoke('getModelSettings');
    },

    /**
     * Delete a saved profile by ID.
     */
    deleteModelProfile(id) {
      const target = String(id || '');
      const idx = rt._modelProfiles.findIndex((p) => p.id === target);
      if (idx === -1) {
        const err = new Error('Model profile not found');
        err.statusCode = 404;
        throw err;
      }
      rt._modelProfiles.splice(idx, 1);
      if (rt._activeProfileId === target) {
        rt._activeProfileId = null;
        invoke('_persistModelSettings');
      }
      invoke('_persistModelProfiles');
      return invoke('getModelSettings');
    },

    /**
     * Probe an OpenAI-compatible endpoint (`GET <baseUrl>/models`) with an 8s timeout.
     */
    async testModelConnection({ baseUrl, apiKey, useCurrentKey = false } = {}) {
      return probeModelConnection({
        baseUrl,
        apiKey,
        useCurrentKey,
        currentBaseUrl: rt.config.openAiBaseUrl,
        currentApiKey: rt.config.openAiApiKey,
        envBaseUrl: rt._envBaseUrl,
        envApiKey: rt._envApiKey
      });
    },

    /**
     * Resolve a role-routed model client (`'research' | 'worker' | 'utility'`) or explicit saved profile ID,
     * falling back cleanly to the primary `rt.model`.
     * @param {'research' | 'worker' | 'utility'} [role]
     * @param {string | null} [explicitProfileId]
     */
    resolveModelForRole(role = 'research', explicitProfileId = null) {
      const targetProfileId = (typeof explicitProfileId === 'string' && explicitProfileId.trim())
        ? explicitProfileId.trim()
        : (role === 'worker'
          ? rt._modelRouting?.workerProfileId
          : role === 'utility'
            ? rt._modelRouting?.utilityProfileId
            : rt._modelRouting?.researchProfileId);
      if (!targetProfileId || !Array.isArray(rt._modelProfiles)) {
        return rt.model;
      }
      const profile = rt._modelProfiles.find((p) => p && p.id === targetProfileId);
      if (!profile) return rt.model;
      const effectiveKey = profile.apiKey
        ? profile.apiKey
        : (urlOriginKey(profile.baseUrl) === urlOriginKey(rt._envBaseUrl) ? rt._envApiKey : '');
      return new ModelClient({
        apiKey: effectiveKey,
        baseUrl: profile.baseUrl,
        model: profile.model,
        temperature: rt.config.temperature,
        reasoningEffort: rt.thinkingLevel,
        apiProtocol: profile.apiProtocol || rt._apiProtocol
      });
    },

    /**
     * Probe local loopback model runtimes (Ollama, LM Studio, local OpenAI-compatible servers).
     */
    async discoverLocalModels() {
      return discoverLocalModelsImpl();
    },

    async getUsageSummary(opts = {}) {
      await ensureInitialized();
      return rt.usageTracker.getUsageSummary(opts);
    },

    async listModelMeta() {
      await ensureInitialized();
      return rt.usageTracker.listModelMeta();
    },

    async setModelMeta(model, patch) {
      await ensureInitialized();
      try {
        return rt.usageTracker.setModelMeta(model, patch);
      } catch (err) {
        if (err instanceof TypeError || err instanceof RangeError) {
          err.statusCode = 400;
          err.code = 'INVALID_MODEL_META';
        }
        throw err;
      }
    },

    async setFallbackChain(profileIds) {
      await ensureInitialized();
      try {
        return rt.automationManager.setFallbackChain(profileIds);
      } catch (err) {
        err.statusCode = 400;
        err.code = err.code || 'INVALID_FALLBACK_CHAIN';
        throw err;
      }
    },

    /**
     * Wrap a model client's `stream()` generator so usage events are recorded once via `rt.usageTracker`.
     * @param {any} baseModel
     * @param {{ sessionId?: string, modelName?: string, source?: string }} params
     */
    _wrapModelForUsage(baseModel, { sessionId, modelName, source } = {}) {
      if (!baseModel || typeof baseModel.stream !== 'function') return baseModel;
      const tracker = rt.usageTracker;
      const startedAt = performance.now();
      let recorded = false;
      const record = (usage) => {
        if (recorded || !usage || typeof usage !== 'object') return;
        recorded = true;
        try {
          tracker.recordUsage({
            sessionId: sessionId || rt._lastActiveSessionId || 'default',
            model: modelName || baseModel.model || rt.config.openAiModel,
            usage,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            source
          });
        } catch (err) {
          console.warn(`[runtime] Failed to record ${source} usage: ${err?.message || err}`);
        }
      };
      return {
        stream: async function* (opts = {}) {
          const inner = baseModel.stream(opts);
          for await (const ev of inner) {
            if (ev?.type === 'usage' && ev.usage && typeof ev.usage === 'object') {
              record(ev.usage);
            } else if (ev?.type === 'done') {
              const doneUsage = ev.usage ?? ev.message?.usage;
              if (doneUsage && typeof doneUsage === 'object') {
                record(doneUsage);
              }
            }
            yield ev;
          }
        }
      };
    }
  };

  return service;
}
