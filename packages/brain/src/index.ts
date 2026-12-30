export { PRODUCT } from '@luci-dev/format';
export { readJsonFile, isRecord } from './fs/readJson.js';
export {
  type ProjectInfo,
  type PackageManager,
  type PackageKind,
  type WorkspacePackage,
  PACKAGE_KIND_LABEL,
  UI_FRAMEWORKS,
  GRAPH_JSON,
  detectProject,
  detectCommands,
  hasSourceFiles,
  isBlinkSupportedStack,
  workspaceFolders,
  workspacePatterns
} from './detect/detector.js';
export {
  type ProjectFacts,
  TEMPLATES_DIR,
  findProjectRoot,
  memoryDir,
  memoryPath,
  projectFacts,
  autoSections,
  templateVars,
  renderTemplate,
  renderTemplateFile,
  buildBrainJson,
  readBrainJson,
  readBrainJsonObject,
  LUCI_SCANNER_IGNORE,
  ensureLuciIgnore,
  ensureLocalDir
} from './layout/brainLayout.js';
export { type WriteBrainOptions, type WriteReport, writeBrain } from './layout/writeBrain.js';
export { luciHome, userBrainDir, DEFAULT_BRAIN_DIR } from './memory/paths.js';
export {
  type MemoryEngineOptions,
  type DecisionInput,
  DECISION_HISTORY_FILE,
  MemoryEngine
} from './memory/memoryEngine.js';
export { GLOBAL_PREFERENCE_FILES, SNAPSHOT_TITLE, writeGlobalBrainSnapshot } from './memory/globalLink.js';
export { type ActiveTask, readActiveTask, archiveActiveTask, writeActiveTask } from './memory/activeTask.js';
export {
  type Polarity,
  type RuleConflict,
  type RuleEntry,
  type RuleScope,
  detectProjectRuleConflicts,
  extractRulesFromMarkdown,
  findRuleConflicts
} from './memory/conflicts.js';
export {
  type AgentFileAction,
  type AgentFileResult,
  agentBlock,
  upsertAgentBlock
} from './agents/agentBlock.js';
export { AGENT_IDS, configureAgent, configureAgents, projectAgents } from './agents/agentFiles.js';
export { type InitOptions, type InitReport, type PackSuggestion, initProject, suggestPacks } from './init/initProject.js';
export {
  type ContextSkill,
  type ProjectContext,
  type ProjectContextOptions,
  CONTEXT_VERSION,
  loadProjectContext,
  readAllPackageRules,
  readPackageRules,
  readProjectGoal,
  readProjectRules
} from './context/projectContext.js';
export { type FoundTool, TOOL_ENV, findTool, userBinDirs } from './codemap/toolLocator.js';
export {
  type GraphPaths,
  type GraphStats,
  type MapFreshness,
  type GenerateResult,
  type RunCommand,
  GRAPHIFY_OUT_DIR,
  GRAPHIFY_PACKAGE,
  GRAPHIFY_VERSION,
  CODE_MAP_SETUP_HINT,
  CodeMap,
  graphPaths,
  locateGraph,
  readGraphStats,
  builtAtCommit,
  mapFreshness,
  hasCodeFiles
} from './codemap/codeMap.js';
export {
  type SharedUsageOptions,
  SHARED_USAGE_MAX_BYTES,
  SHARED_USAGE_MAX_FILES,
  SHARED_USAGE_MAX_MS,
  sharedComponentUsage
} from './codemap/sharedUsage.js';
export {
  type EnsureOptions,
  type EnsureResult,
  CODE_MAP_PITCH,
  GraphifyInstaller,
  ensureGraphify,
  uvInstallCommand
} from './codemap/installer.js';
export {
  type DocAnalysis,
  type DocSection,
  type IntakeReport,
  type SectionKind,
  INTAKE_EXTENSIONS,
  MAX_INTAKE_BYTES,
  analyzeDoc,
  intakeDocs,
  kindOf,
  splitSections
} from './intake/intake.js';
export { type NewFeedback, FeedbackError, FeedbackStore, writeAtomic } from './feedback/feedbackStore.js';
export { type DesignFile, DESIGN_FILE_NAME, MAX_DESIGN_BYTES, DesignError, DesignStore } from './design/designStore.js';
export { type CaptureRule, captureRule, proposeCaptureRule } from './design/captureRule.js';
export { type BaselineReport, MAX_STYLESHEETS, canWriteBaseline, findStylesheets, writeBaseline } from './design/baseline.js';
export { CHECKS_FILE, CheckStore, MAX_CHECK_RUNS } from './design/checkStore.js';
export {
  extractExportedComponents,
  scanCodeComponents,
  detectCodeComponentChanges
} from './design/codeComponents.js';
export {
  FIGMA_DIR,
  FIGMA_IMPORTS_DIR,
  FIGMA_LAYERS_FILE,
  FIGMA_TOKENS_FILE,
  FIGMA_QUESTIONS_FILE,
  FIGMA_PENDING_FILE,
  FigmaError,
  FigmaStore,
  type FigmaImportReport,
  type FigmaMatchedRuleSummary,
  type FigmaStatusSummary
} from './design/figmaStore.js';
export {
  ON_SPEC_FILE,
  SPEC_REPORT_FILE,
  RULES_META_FILE,
  SpecError,
  SpecStore,
  activeTaskKey,
  normalizeRuleKey
} from './design/specStore.js';
export {
  USER_PROFILE_FILE,
  DEFAULT_USER_ROLE,
  DEFAULT_UPDATE_PREFERENCES,
  isReviewerRole,
  type UpdatePreferences,
  type UserProfile,
  userProfilePath,
  hasSavedUserRole,
  readUserRole,
  readUserProfile,
  writeUserRole,
  readUpdatePreferences,
  writeUpdatePreferences
} from './memory/userProfile.js';
export {
  UPDATE_CACHE_FILE,
  UPDATE_CACHE_TTL_MS,
  NPM_LATEST_URL,
  GITHUB_REPO_SLUG,
  GITHUB_RELEASES_PAGE,
  NO_UPDATE_CHECK_ENV,
  type UpdateCache,
  type InstallMethod,
  type UpdateStatus,
  type UpgradeResult,
  type FetchLike,
  type CommandRunner,
  type CheckUpdateOptions,
  type RunUpgradeOptions,
  compareSemver,
  updateCachePath,
  readUpdateCache,
  writeUpdateCache,
  clearUpdateCache,
  detectInstallMethod,
  formatReleaseNotesExcerpt,
  formatWindowsShellArg,
  defaultUpgradeRunner,
  isUpdateCheckEnvDisabled,
  isLuciBinEexist,
  getUpdateStatus,
  runCliUpgrade
} from './updates/updateChecker.js';
export {
  GATE_AGENTS,
  type GateAgent,
  HOOK_KINDS,
  type HookKind,
  BLINK_AGENTS,
  type BlinkAgent,
  BLINK_UNSUPPORTED_AGENTS,
  GATE_SHIM_FILE,
  LEGACY_GATE_SHIM_REL,
  GATE_SHIM_REL,
  GATE_SHIM_UPDATED,
  BLINK_SHIM_FILE,
  BLINK_SHIM_REL,
  BLINK_POST_TOOL_MATCHER,
  BLINK_PRE_TOOL_MATCHER,
  BLINK_HOOK_PHASES,
  type BlinkHookPhase,
  BLINK_HOOK_EVENTS,
  EDITED_FILES_REL,
  DEFAULT_ON_SPEC_CONFIG,
  GATE_HOOK_FILES,
  HOOKS_DOCS_URL,
  type HookInstallResult,
  type LegacyGateHookLocation,
  type HookInspection,
  type HookMigrationResult,
  type RemovableHookEntry,
  type PartitionedHookTargets,
  type GateEvalOptions,
  type GateOutcome,
  type JsonObjectRead,
  isGateAgent,
  isBlinkAgent,
  toGateAgent,
  toBlinkAgent,
  supportsEditTracking,
  gateHookCommand,
  blinkHookCommand,
  isLuciBlinkCommand,
  blinkHookPhase,
  recordBlinkGateDecision,
  isLuciGateCommand,
  isLegacyLuciGateCommand,
  hookParseErrorMessage,
  hookManualRemoveMessage,
  legacyManualHookDetail,
  legacyManualHookWarning,
  hasManualGateHook,
  hasLegacyManualGateHook,
  stripJsonComments,
  readJsonObject,
  targetGateHookFiles,
  partitionTargetHookFiles,
  readOnSpecConfig,
  writeOnSpecConfig,
  readBlinkConfig,
  writeBlinkConfig,
  renderGateShim,
  writeGateShim,
  refreshGateShim,
  renderBlinkShim,
  writeBlinkShim,
  resolveBlinkHookFile,
  installAgentHooks,
  migrateAgentHooks,
  removeAgentHooks,
  inspectAgentHooks,
  installedAgentHooks,
  listRemovableAgentHooks,
  isHooksDirGitIgnored,
  evaluateAgentGate
} from './hooks/agentGate.js';
export {
  DEFAULT_MAX_STORYBOOK_STORIES,
  type CrawlOptions,
  type CrawlPageResult,
  type CrawlProgress,
  type CrawlSiteResult,
  type DiscoverStorybookOptions,
  type StorybookManifestFetcher,
  type StorybookManifestResponse,
  crawlSite,
  discoverStorybookUrls,
  getCaptureScript,
  launchCrawlerBrowser,
  resolveCrawlUrl
} from './design/crawl.js';
export { type StartReport, type UpdateReport, startProject, updateProject, generatedFiles } from './init/startUpdate.js';
export {
  type Check,
  type CheckStatus,
  type Diagnosis,
  type DiagnoseOptions,
  type ProjectSummary,
  GLOBAL_INSTALL_TIP,
  WINDOWS_POWERSHELL_TIP,
  diagnose,
  isLuciOnPath
} from './doctor/diagnose.js';
