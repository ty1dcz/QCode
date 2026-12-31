/**
 * Unified barrel export for the CS2 Demo Agent pipeline.
 */

export {
  detectCsDemoEnv,
  pickBestEncoder,
  isCs2Running,
  getDemoDirectories,
  getExtraDemoDirs,
  listAvailableDemos,
  listDemoArchives,
  extractDemoArchive,
} from './deps-manager.js';

export {
  openDemoIndex,
  getCachedDemoMeta,
  upsertDemoMeta,
  indexDemoEntries,
  enrichAndSearchDemos,
} from './demo-index.js';

export {
  MAP_METADATA,
  SUPPORTED_MAPS,
  normalizeMapName,
  getMapMeta,
  formatPlaceName,
  resolveCallout,
  worldToRadar,
  resolveRadarImage,
} from './map-data.js';

export {
  parseDemoSummary,
  extractClipTicks,
} from './parser.js';

export {
  detectHighlights,
  detectLowlights,
  buildStoryboard,
} from './highlights.js';

export {
  buildAssOverlay,
  buildFfmpegArgs,
  renderRadarClip,
  renderMiniRadarClip,
} from './radar-renderer.js';

export {
  resolveQualityCrf,
  buildFfmpegEncoderArgs,
  buildSandboxVideoConfig,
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
  buildAtempoChain,
  computeSlowMoWindows,
  applySlowMoPostProcess,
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

export {
  buildCoachReport,
  formatCoachReportMarkdown,
  formatCoachReportHtml,
} from './coach-report.js';

export {
  buildInteractiveReplayData,
} from './replay-data.js';

export {
  buildVerticalShortsFilterGraph,
  convertVideoToVerticalShorts,
  buildSeasonMontagePlan,
  renderSeasonMontage,
} from './montage.js';
