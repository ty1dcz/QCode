/**
 * Unified barrel export for the CS2 Demo Agent pipeline.
 */

export {
  detectCsDemoEnv,
  pickBestEncoder,
  isCs2Running,
  getDemoDirectories,
  listAvailableDemos,
} from './deps-manager.js';

export {
  MAP_METADATA,
  SUPPORTED_MAPS,
  normalizeMapName,
  getMapMeta,
  worldToRadar,
  resolveRadarImage,
} from './map-data.js';

export {
  parseDemoSummary,
  extractClipTicks,
} from './parser.js';

export {
  detectHighlights,
  buildStoryboard,
} from './highlights.js';

export {
  buildAssOverlay,
  renderRadarClip,
} from './radar-renderer.js';

export {
  buildMirvCmdXml,
  parseQcsMarker,
  RecordingGate,
  NetconClient,
  buildHlaeLaunchArgs,
  buildHlaeClipSchedule,
  buildHlaeClipConfig,
  runNetconSession,
  renderHlaeClip,
  renderHlaeHighlightReel,
} from './hlae-renderer.js';

export {
  ALLOWED_BGM_EXTENSIONS,
  BUILTIN_BGM_PRESETS,
  listAvailableBgms,
  resolveBgmSelection,
  mixBgmIntoVideo,
  applyBgmToRenderedVideo,
  probeVideo,
  extractThumbnail,
  concatClips,
  createRenderJobManager,
  renderHighlightReel,
} from './video-pipeline.js';

export {
  BGM_SAMPLE_RATE,
  BGM_SCALES,
  BGM_STYLES,
  parseNoteToMidi,
  listBgmComposeStyles,
  composeOriginalBgm,
  saveComposedBgm,
  analyzeStoryboardForBgm,
} from './bgm-composer.js';
