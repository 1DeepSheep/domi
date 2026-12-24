const { attachmentDisplayName } = require("../shared/attachment-names.mjs");
const { lockAttachmentBatch, writeNamedAttachment, removeEmptyAttachmentImportDirectory } = require("./attachment-storage.cjs");
const { app, autoUpdater: nativeAutoUpdater, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, net, Notification, powerMonitor, protocol, safeStorage, session, shell } = require("electron");
const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const { createCodexNetworkResolver } = require("./codex-network.cjs");
const { maybeInstallApplication } = require("./application-installation.cjs");
const { workflowCapabilities, verifyCodexWorkflow, verifyWorkspace } = require("./codex-onboarding.cjs");
const { sanitizeDiagnosticReport } = require("./diagnostic-report.cjs");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { promisify } = require("node:util");
const { CodexThreadReclaimer } = require("./codex-thread-reclaimer.cjs");
const codexThreadReclaimer = new CodexThreadReclaimer({
  onError: error => appendRuntimeLog("codex-thread-release-deferred", { code: error?.code || "release-failed" })
});
let codexIdleReleaseTimer = null;
const {
  CodexAppServer,
  codexEnvironment,
  resolveCodexBinary
} = require("./codex-app-server.cjs");
const {
  CodexBootstrapService,
  createElectronNetFetcher,
  fetchOfficialInstaller
} = require("./codex-bootstrap.cjs");
const {
  CodexConnectionTestController,
  normalizeConnectionTestRequestId
} = require("./codex-connection-test.cjs");
const { desktopInstalls, isDesktopRuntimePath, newestRuntime, stamp, visibleModels } = require("./codex-discovery.cjs");
const { CodexRuntimeManager } = require("./codex-runtime.cjs");
const { WorkbenchStateStore } = require("./state-store.cjs");
const { DesktopNotificationService } = require("./desktop-notifications.cjs");
const { DomiIntegration } = require("./domi-integration.cjs");
const { SourcingService } = require("./sourcing-service.cjs");
const { TodoDailyScheduler } = require("./todo-daily-scheduler.cjs");
const { TodoRunWatchdog, isTodoSyncRun } = require("./todo-run-watchdog.cjs");
const { PlaudRecallService } = require("./plaud-recall-model.cjs");
const plaudRecallService = new PlaudRecallService();
const { resolveLarkCliForChild } = require("./lark-runtime.cjs");
const { resolveEntityWorkspaceWithRecovery } = require("./entity-workspace-recovery.cjs");
const {
  classifyFeishuDocumentIntentFromRun,
  classifyFeishuWriteIntentFromRun,
  feishuMarkdownSourceCandidates,
  safeFeishuExportContext
} = require("./feishu-document-intent.cjs");
const {
  DomiPluginActivationGate, DomiPluginManager, codexCheckFailureDetails, pluginCheckFailure
} = require("./domi-plugin-manager.cjs");
const {
  AppSettingsService,
  parseCalendarRecipients
} = require("./app-settings.cjs");
const { UpdateService } = require("./update-service.cjs");
const { ServiceCoordinator } = require("./service-coordinator.cjs");
const { SkillHubService } = require("./skill-hub.cjs");
const {
  normalizedSlidesDeliveryPolicy,
  extractLocalFileLinks,
  slidesDeliveryCorrectionPrompt,
  validateSlidesDeliveryOutput
} = require("./slides-delivery.cjs");
const { producedSlides } = require("../services/wechat-bridge/src/slides-produced.cjs");
const { isSlidesInputRequest } = require("../services/wechat-bridge/src/slides-response-policy.cjs");
const {
  classifyCodexTurnStatus,
  codexReconnectNotice
} = require("./codex-turn-status.cjs");
const { isSelectedCodexConnectionReady } = require("./codex-protocol.cjs");
const {
  createRunUsageTracker,
  observeRawResponseUsage,
  observeThreadTokenUsage,
  runUsageSnapshot
} = require("./codex-token-usage.cjs");
const {
  bindCodexRunToTurn,
  codexClientIdleForSkillReload,
  codexRunExecutionMode,
  normalizeCodexRoutingParams,
  partitionCodexRuns,
  prepareCodexRunForNextTurn,
  requestCodexTurn,
  resolveCodexActiveRun,
  threadPersistenceOptions
} = require("./codex-run-context.cjs");
const {
  buildMarkdownClipboardPayload,
  detectImageMime,
  resolveMarkdownImagePath,
  savePastedMarkdownImage
} = require("./markdown-assets.cjs");
const {
  createDocumentLibraryEntry,
  documentLibraryLocation,
  ensureDocumentLibraryStructure,
  listDocumentLibrary
} = require("./document-library.cjs");
const { DocumentSearchService } = require("./document-search-service.cjs");
const { normalizeWebResource } = require("./resource-target.cjs");
const { normalizeLocalDocumentResource } = require("./document-resource.cjs");
const { prepareApplicationBrandPaths } = require("./brand-migration.cjs");
const { withMediaRuntimeEnvironment } = require("./media-runtime.cjs");
const {
  preparedProjectResearchCacheContext,
  prepareProjectResearchCache,
  markProjectMaterialIndexInjected,
  updateProjectResearchCache
} = require("./research-cache.cjs");
const {
  isEntityWorkspace: workspaceIsEntity,
  pathIsWithin,
  projectResearchCacheScope: resolveProjectResearchCacheScope,
  stableDescendantRealPath,
  validCodexWorkspace: validateCodexWorkspace
} = require("./workspace-boundary.cjs");

const brandPaths = prepareApplicationBrandPaths(app);
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const execFileAsync = promisify(execFile);
const pdfProtocol = "domi-pdf";
const markdownAssetProtocol = "domi-asset";

protocol.registerSchemesAsPrivileged([
  {
    scheme: pdfProtocol,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true
    }
  },
  {
    scheme: markdownAssetProtocol,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true
    }
  }
]);
const activeRuns = new Map();
// Reconcile a missed terminal event when the user presses Stop after completion.
const terminalRunEvents = new Map();
const startingCodexRunIds = new Set();
const cancelledCodexRunIds = new Set();
const startingCodexThreadIds = new Set();
const todoRunWatchdog = new TodoRunWatchdog({
  isRunning: runId => activeRuns.has(runId) || startingCodexRunIds.has(runId),
  stop: runId => stopCodex(runId),
  onDeadline: runId => appendRuntimeLog("todo-run-deadline", { runId })
});
const liveCodexThreads = new Map();
const codexThreadTurnIds = new Map();
const codexThreadSandboxPolicies = new Map();
const resolvedCodexUserInputs = new Map();
const pendingRunPostProcessing = new Set();
let researchCacheWriteQueue = Promise.resolve();
const NON_ARCHIVED_WORKFLOWS = new Set([
  "deal-negotiation",
  "desk-research",
  "domi-router",
  "ic-memo",
  "investment-analysis",
  "investment-mgmt",
  "investment-radar",
  "investment-review",
  "meeting-prep",
  "meeting-note",
  "people-intake",
  "project-intake",
  "project-research",
  "schedule",
  "sourcing",
  "underwater-sourcing",
  "task"
]);
const allowedMarkdownAssetPaths = new Set();
const CODEX_RUN_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const CODEX_CHECK_CACHE_TTL_MS = 60 * 1000;
const CODEX_VERSION_CHECK_TIMEOUT_MS = 10_000;
const CODEX_HEALTH_REQUEST_TIMEOUT_MS = 20_000;
const codexConnectionTests = new CodexConnectionTestController();
const codexNetwork = createCodexNetworkResolver({ resolveProxy: url => session.defaultSession.resolveProxy(url) });
let codexNetworkDiagnostic = null;
let codexNetworkReloadPending = false;
const LARK_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;
const DOCUMENT_LIBRARY_CACHE_TTL_MS = 60 * 1000;
let documentLibraryCache = {
  key: "",
  expiresAt: 0,
  snapshot: null
};
let documentSearchService = null;
const externalDomiWorkflows = new Map([
  ["skill-creator", "按你的确认在 Codex 用户 Skill 目录创建并验证个人 Skill；不会修改 domi 官方 Skill"],
  ["domi-analyst", "使用 domi-AI分析师，并可能读取当前 domi 资料库"],
  ["domi-router", "访问 PLAUD、domi 恢复队列和当前资料库，并可能按工作流更新记录"],
  ["plaud-connection-assist", "检查 domi 内置音频运行时和 PLAUD 专用浏览器 Profile，并协助完成用户自己的 PLAUD 登录"],
  ["meeting-prep", "读取当前项目、人脉、文档和材料及公开信息，生成只读会前简报"],
  ["people-intake", "使用 domi 人物研究入库工作流检索公开信息、查重并更新当前人脉库"],
  ["project-research", "使用 domi Router 读取内部项目材料、当前文档库与公开信息源，完成项目只读研究"],
  ["project-intake", "使用 domi Router 完成项目研究、投资快评，并更新当前项目库"],
  ["investment-radar", "联网检索和核验最新行业新闻，并更新当前行业事件库"],
  ["task", "读取项目、人脉、行业动态和 1.待办事项文档，并更新待办事项与状态"],
  ["schedule", "整理主题、时间和地点，并向用户指定的一个或多个参会人发送 Outlook 日程邀请"],
  ["desk-research", "访问当前项目库、文档、材料和联网数据源，并可能按要求回填研究成果"],
  ["sourcing", "访问当前人脉库和公开信息源，并可能按要求更新人脉记录"],
  ["underwater-sourcing", "持续检索创始人与早期创业项目，查重并按水下项目设置更新本地项目库、人脉库和搜索台账"],
  ["investment-mgmt", "访问并可能更新当前项目库、文档与本地材料"]
]);
const legacyFeishuPrimaryWriteWorkflows = new Set([
  "domi-router",
  "people-intake",
  "project-intake",
  "investment-radar",
  "investment-mgmt",
  "sourcing",
  "task"
]);
const larkRequestPattern = /(?:飞书|lark|wiki|watching\s*list|项目库|人脉库|people|onedrive|项目文档|交流文档|线上文档|1\.\s*待办事项|1\.\s*task|待办事项|任务建议)/i;
const feishuReferenceRequestPattern = /(?:飞书|lark|wiki|watching\s*list|线上文档)/i;

const appName = brandPaths.appName;
const rootDir = path.resolve(__dirname, "..");
const runtimeLogPath = path.join(brandPaths.userDataPath, "logs", "runtime.jsonl");
const runtimeLogArchivePath = `${runtimeLogPath}.1`;
const RUNTIME_LOG_MAX_BYTES = 2 * 1024 * 1024;
const legacyDevelopmentWorkspace = path.join(rootDir, "demo-workspace");
const demoWorkspace = brandPaths.workspacePath;
const outputDir = path.join(demoWorkspace, "outputs");
const projectsDir = path.join(demoWorkspace, "projects");
const appIconPath = path.join(rootDir, "public", "domi-dock-icon.png");

let codexClient = null;
let codexCheckGeneration = 0;
let codexRuntimeReadinessPromise = null;
let activeCodexRuntime = null;
let runtimeSourcesKey = "";
let lastCatalogKey = "";
let lastCatalogRefreshAt = 0;
let stateStore = null;
let desktopNotifications = null;
let domiIntegration = null;
let sourcingService = null;
let todoDailyScheduler = null;
let domiPluginManager = null;
let domiPluginActivationGate = null;
let appSettings = null;
let codexBootstrap = null;
let codexRuntimeManager = null;
let updateService = null;
let skillHubService = null;
let skillHubCodexReloadPending = false;
const serviceCoordinator = new ServiceCoordinator();

if (!hasSingleInstanceLock) {
  app.quit();
}

function boundedRuntimeText(value, limit = 8_000) {
  if (value === undefined || value === null) return "";
  return String(value).slice(0, limit);
}

function appendRuntimeLog(event, details = {}) {
  try {
    fs.mkdirSync(path.dirname(runtimeLogPath), { recursive: true });
    if (fs.existsSync(runtimeLogPath) && fs.statSync(runtimeLogPath).size >= RUNTIME_LOG_MAX_BYTES) {
      fs.rmSync(runtimeLogArchivePath, { force: true });
      fs.renameSync(runtimeLogPath, runtimeLogArchivePath);
    }
    fs.appendFileSync(runtimeLogPath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      event: boundedRuntimeText(event, 120),
      ...details
    })}\n`, "utf8");
  } catch (error) {
    console.error("[runtime-log] 无法写入诊断日志", error);
  }
}

function migrateLegacyDevelopmentWorkspace() {
  if (app.isPackaged || !fs.existsSync(legacyDevelopmentWorkspace)) return;
  const markerDir = path.join(app.getPath("userData"), "migrations");
  const markerPath = path.join(markerDir, "development-workspace-v1.json");
  if (fs.existsSync(markerPath)) return;

  fs.mkdirSync(path.dirname(demoWorkspace), { recursive: true });
  fs.cpSync(legacyDevelopmentWorkspace, demoWorkspace, {
    recursive: true,
    force: false,
    errorOnExist: false
  });
  fs.mkdirSync(markerDir, { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({
    migratedAt: new Date().toISOString(),
    source: legacyDevelopmentWorkspace,
    destination: demoWorkspace
  }, null, 2));
}

function ensureDemoWorkspace() {
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
}

function getStateStore() {
  if (!stateStore) {
    stateStore = new WorkbenchStateStore({
      databasePath: path.join(app.getPath("userData"), "domi.sqlite3"),
      projectsDir
    });
  }
  return stateStore;
}

function getDomiIntegration() {
  if (!domiIntegration) {
    domiIntegration = new DomiIntegration({
      stateStore: getStateStore(),
      configProvider: () => getAppSettings().load().settings,
      domiConfigPath: path.join(app.getPath("userData"), "domi-plugin-config.json"),
      plaudOutputDir: path.join(demoWorkspace, "work", "domi", "plaud"),
      podcastCacheDir: path.join(app.getPath("userData"), "Cache", "podcasts"),
      onPlaudDiagnostic: (diagnostic) => appendRuntimeLog("plaud-browser-lifecycle", diagnostic),
      onPlaudReaderAvailability: (state) => {
        serviceCoordinator.invalidate("domi:plaud-list");
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send("domi:plaud-reader-availability", state);
          }
        }
        appendRuntimeLog("plaud-reader-availability", {
          available: state.available, activeOwners: state.activeOwners, generation: state.generation
        });
      }
    });
  }
  return domiIntegration;
}

function getSourcingService() {
  if (!sourcingService) sourcingService = new SourcingService({ integration: getDomiIntegration() });
  return sourcingService;
}

function getTodoDailyScheduler() {
  if (!todoDailyScheduler) todoDailyScheduler = new TodoDailyScheduler({
    filePath: path.join(app.getPath("userData"), "todo-daily-schedule.json")
  });
  return todoDailyScheduler;
}

function todoDailyRepositoryIdentity() {
  const settings = getAppSettings().load().settings;
  const local = settings.storageBackend === "local";
  const source = local
    ? ["local", settings.localRepositoryDir, settings.localDatabasePath, settings.localLibraryDir]
    : ["feishu", settings.projectBaseToken, settings.projectTableId, settings.peopleBaseToken,
      settings.peopleTableId, settings.radarBaseToken, settings.radarTableId,
      settings.wikiSpaceId, settings.taskDocumentUrl, settings.localLibraryDir];
  if (!settings.onboardingComplete || (local
    ? !settings.localRepositoryDir || !settings.localDatabasePath
    : !settings.projectBaseToken || !settings.projectTableId || !settings.peopleBaseToken || !settings.peopleTableId)) {
    throw new Error("连接资料库后，每天会自动更新待办。");
  }
  // Return an opaque scope so a completion can still target the original
  // library after settings change, without sending private source identifiers.
  return crypto.createHash("sha256").update(JSON.stringify(source.map(value => String(value || "").trim()))).digest("hex");
}

function todoDailyRuntimeStatus(repositoryIdentity) {
  const status = getTodoDailyScheduler().status({ repositoryIdentity });
  const survivingTodoRun = [...activeRuns.values()].some(run => !run.finished
    && (String(run.runId || "").startsWith("todo-sync-") || run.workflowId === "task"));
  const startingTodoRun = [...startingCodexRunIds].some(id => String(id).startsWith("todo-sync-"));
  // A renderer reload loses its local timer, but cannot start another writer
  // while an earlier model job remains alive in the main process.
  return { ...status, repositoryIdentity, ...(survivingTodoRun || startingTodoRun
    ? { state: "running", due: false, running: true, nextRunAt: Math.max(status.nextRunAt, Date.now() + 60_000) }
    : {}) };
}

function getDesktopNotifications() {
  if (!desktopNotifications) {
    desktopNotifications = new DesktopNotificationService({
      Notification,
      // Keep cache initialization inside the service's error boundary so a
      // damaged/unavailable database cannot prevent the main window opening.
      stateStore: {
        loadCache: (key) => getStateStore().loadCache(key),
        saveCache: (key, value) => getStateStore().saveCache(key, value)
      },
      iconProvider: () => nativeImage.createFromPath(appIconPath),
      focusWindow: () => {
        let win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
        if (!win) { createWindow(); win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed()); }
        if (!win) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      },
      publishClick: (target) => {
        const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
        // The persisted pending target survives startup/reload until the
        // renderer explicitly consumes it after its thread list is available.
        if (win && !win.webContents.isDestroyed() && !win.webContents.isLoadingMainFrame()) {
          win.webContents.send("app:notification-clicked", target);
        }
      },
      setBadge: (value) => { if (process.platform === "darwin") app.dock?.setBadge(value); },
      onError: (stage) => appendRuntimeLog("desktop-notification-error", { stage })
    });
  }
  return desktopNotifications;
}

async function withPlaudPluginActivation(operation) {
  const integration = getDomiIntegration();
  const owner = `plugin-activation:${crypto.randomUUID()}`;
  try {
    // This pauses new readers immediately, drains existing sync/queue work,
    // then closes the old worker before Codex can remove its plugin directory.
    await integration.reservePlaudForWorkflow(owner);
    return await operation();
  } finally {
    // The existing availability event invalidates the PLAUD list and resumes
    // read-only refreshes. It never replays a submitted generation operation.
    integration.releasePlaudWorkflow(owner);
  }
}

function getDomiPluginManager({ readOnly = false } = {}) {
  if (!domiPluginManager) {
    const bundledRoot = app.isPackaged
      ? path.join(process.resourcesPath, "domi-plugin")
      : path.join(rootDir, "build", "domi-plugin");
    const bundledLockPath = app.isPackaged
      ? path.join(process.resourcesPath, "domi-plugin-lock.json")
      : path.join(rootDir, "build", "domi-plugin-lock.json");
    domiPluginManager = new DomiPluginManager({
      userDataPath: brandPaths.pluginRuntimePath,
      bundledPluginRoot: bundledRoot,
      bundledLockPath,
      clientVersion: app.getVersion(),
      recoverTransactions: false,
      withActivationLease: withPlaudPluginActivation,
      remoteUpdateEnabled: process.env.DOMI_PLUGIN_AUTO_UPDATE !== "0"
    });
  }
  return domiPluginManager;
}

function domiOfficialSkillNames() {
  try {
    const manager = getDomiPluginManager();
    const plugin = manager.installedInfo() || manager.bundledInfo();
    const skillRoot = plugin?.root ? path.join(plugin.root, "skills") : "";
    if (!skillRoot || !fs.existsSync(skillRoot)) return [];
    return fs.readdirSync(skillRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(skillRoot, entry.name, "SKILL.md")))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function getDomiPluginActivationGate() {
  if (!domiPluginActivationGate) {
    domiPluginActivationGate = new DomiPluginActivationGate({
      isBusy: () => updateRestartPreparing || applicationQuitFlushStarted
        || !codexClientIdleForSkillReload(activeRuns, startingCodexRunIds)
        // Internal long operations may predate their IPC read lease. Defer
        // activation instead of holding its global slot while they finish.
        || Boolean(domiIntegration?.plaudSyncPromise || domiIntegration?.podcastProcessPromises.size),
      installedInfo: () => getDomiPluginManager().installedInfo(),
      ensure: (request) => getDomiPluginManager().ensure(request),
      isRequestCurrent: (request) => request.runtimeKey === codexCheckRuntimeKey(),
      onActivated: async () => {
        resetCodexClient();
        // Reopen the local transport before notifying read-only observers.
        // They must never need to reset the client or start a model task.
        if (!applicationQuitFlushStarted && !updateRestartPreparing) {
          try {
            await getCodexClient().start();
          } catch (error) {
            // A transient local handshake failure must not strand read-only
            // observers with no live transport after a successful upgrade.
            appendRuntimeLog("domi-plugin-transport-retry", codexCheckFailureDetails(error, "plugin/transport"));
            if (!applicationQuitFlushStarted && !updateRestartPreparing) await getCodexClient().start();
          }
        }
      },
      onSettled: (result, request) => {
        if (applicationQuitFlushStarted || updateRestartPreparing
          || request.runtimeKey !== codexCheckRuntimeKey()) return;
        serviceCoordinator.invalidate("codex:check");
        serviceCoordinator.invalidate("domi:status");
        const state = {
          ok: result.ok === true, updated: result.updated === true,
          status: result.status || (result.ok ? "ready" : "check-failed"),
          reason: result.reason || "", version: result.version || ""
        };
        appendRuntimeLog("domi-plugin-activation", state);
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send("codex:plugin-state", state);
        }
      }
    });
  }
  return domiPluginActivationGate;
}

function getSkillHubService() {
  if (!skillHubService) {
    skillHubService = new SkillHubService({
      userDataPath: brandPaths.userDataPath,
      officialSkillNames: domiOfficialSkillNames()
    });
  } else {
    // The managed domi plugin can update independently while the app is open.
    // Refresh this display-only conflict set for every Skill Hub operation.
    skillHubService.setOfficialSkillNames(domiOfficialSkillNames());
  }
  const manager = getDomiPluginManager();
  const bundledPlugin = manager.bundledInfo();
  skillHubService.setOfficialPlugin(manager.installedInfo() || bundledPlugin, bundledPlugin);
  return skillHubService;
}

function getCodexRuntime() {
  const runtime = withMediaRuntimeEnvironment(getAppSettings().runtime());
  const larkCliPath = resolveLarkCliForChild({
    appRoot: rootDir,
    resourcesPath: process.resourcesPath,
    targetArch: process.arch,
    fallbackPath: getDomiIntegration().larkCli
  });
  return {
    ...runtime,
    env: {
      ...(runtime.env || {}),
      CODEX_HOME: process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex"),
      ...(larkCliPath ? { LARK_CLI_PATH: larkCliPath } : {})
    }
  };
}

async function getPreparedCodexRuntime({ refresh = false } = {}) {
  const runtime = getCodexRuntime();
  const target = runtime.authMode === "relay"
    ? { authMode: "relay", providerEndpoint: runtime.apiBaseUrl }
    : getCodexBootstrap().connectionTarget();
  let network = await codexNetwork.resolve({ env: process.env, ...target, refresh });
  // A newer concurrent refresh owns the routing decision. Join it once instead
  // of treating the superseded lookup as a user-visible connection failure.
  if (network.diagnostic?.status === "superseded") network = await codexNetwork.resolve({ env: process.env, ...target });
  codexNetworkDiagnostic = { ...network.diagnostic, ok: network.ok };
  if (network.ok === false) {
    const error = new Error(network.diagnostic?.message || "当前网络规则无法自动应用。请在 VPN 中启用适用于所有应用的连接方式，然后重新检查。");
    error.code = "DOMI_CODEX_NETWORK_CONFIGURATION";
    throw error;
  }
  const networkFingerprint = crypto.createHash("sha256").update(JSON.stringify(network.env)).digest("hex");
  return { ...runtime, networkFingerprint, env: { ...runtime.env, ...network.env } };
}

function getAppSettings() {
  if (!appSettings) {
    appSettings = new AppSettingsService({
      stateStore: getStateStore(),
      safeStorage,
      defaultRepositoryDir: path.join(brandPaths.development ? demoWorkspace : app.getPath("documents"), "domi工作区"),
      domiConfigPath: path.join(app.getPath("userData"), "domi-plugin-config.json"),
      developmentFallbackConfigPath: brandPaths.development
        && process.env.DOMI_DEV_ISOLATED !== "1"
        ? path.join(brandPaths.productionUserDataPath, "domi-plugin-config.json")
        : ""
    });
    const inherited = appSettings.bootstrapDevelopmentLocalRepository();
    if (inherited.applied) {
      appendRuntimeLog("development-local-repository-reused", {
        productionConfigurationCopied: false,
        sharedDatabase: false
      });
    }
  }
  return appSettings;
}

function getCodexBootstrap() {
  if (!codexBootstrap) {
    const electronFetcher = createElectronNetFetcher(net);
    codexBootstrap = new CodexBootstrapService({
      codexHome: process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex"),
      fetchInstaller: () => fetchOfficialInstaller(electronFetcher),
      installBundled: () => getCodexRuntimeManager().installBundled(),
      runtimeManager: getCodexRuntimeManager(),
      installerEnvironment: resolveCodexInstallerProxyEnvironment
    });
  }
  return codexBootstrap;
}

function getCodexRuntimeManager() {
  if (!codexRuntimeManager) {
    const runtimeRoot = app.isPackaged
      ? path.join(process.resourcesPath, "codex-runtime")
      : path.join(rootDir, "build", `codex-runtime-${process.arch}`);
    codexRuntimeManager = new CodexRuntimeManager({
      archivePath: path.join(runtimeRoot, "codex-package.tar.gz"),
      manifestPath: path.join(runtimeRoot, "manifest.json")
    });
  }
  return codexRuntimeManager;
}

function codexSources() {
  const manager = getCodexRuntimeManager();
  const candidates = app.isPackaged ? desktopInstalls() : [];
  const managedBinary = path.join(manager.currentLink(), "bin", "codex");
  const configured = getAppSettings().load().settings.codexPath;
  const custom = configured && !configured.startsWith(manager.packageRoot() + path.sep)
    && !isDesktopRuntimePath(configured) ? configured : "";
  return {
    manager, candidates, custom,
    key: JSON.stringify([custom, stamp(custom), stamp(managedBinary), stamp(manager.statePath()),
      ...candidates.map(candidate => [candidate.binary, candidate.identity])])
  };
}

function canSwitchCodexRuntime(startingRunId) {
  const onlyOwnStart = startingCodexRunIds.size === 1 && startingCodexRunIds.has(startingRunId);
  return !applicationQuitFlushStarted && !updateRestartPreparing
    && activeRuns.size === 0 && (!startingCodexRunIds.size || onlyOwnStart)
    && !pendingRunPostProcessing.size && !codexThreadReclaimer.pending.size
    && !codexClient?.pending.size && !domiPluginActivationGate?.pending && !domiPluginActivationGate?.readers;
}

function ensureCodexRuntimeReady(startingRunId) {
  if (codexRuntimeReadinessPromise) return codexRuntimeReadinessPromise;
  const sources = codexSources();
  if (activeCodexRuntime && (runtimeSourcesKey === sources.key || !canSwitchCodexRuntime(startingRunId))) {
    return Promise.resolve(activeCodexRuntime);
  }
  codexRuntimeReadinessPromise = (async () => {
    let result;
    if (!app.isPackaged || sources.custom) {
      const configured = sources.custom || getAppSettings().load().settings.codexPath;
      result = await getCodexBootstrap().status(configured);
    } else {
      result = await getCodexBootstrap().install();
      const state = sources.manager.readState();
      if (!state.rolledBackAt || state.currentTarget !== result.currentTarget) {
        result = await newestRuntime(result, sources.candidates);
      }
    }
    if (!result.ok) throw new Error(result.error || "无法准备 Codex Runtime。");
    if (activeCodexRuntime && !canSwitchCodexRuntime(startingRunId)) return activeCodexRuntime;
    const canonicalPath = resolveCodexBinary(result.path);
    const identity = result.identity || stamp(canonicalPath);
    const replaced = activeCodexRuntime && (activeCodexRuntime.path !== canonicalPath || activeCodexRuntime.identity !== identity);
    const configuredPath = getAppSettings().load().settings.codexPath;
    if (canonicalPath !== configuredPath) getAppSettings().save({ codexPath: canonicalPath });
    if (codexClient && (replaced || configuredPath !== canonicalPath)) resetCodexClient();
    activeCodexRuntime = { ...result, path: canonicalPath, identity };
    runtimeSourcesKey = sources.key;
    appendRuntimeLog("codex-runtime-ready", { source: result.source || "configured", version: result.version });
    return activeCodexRuntime;
  })().finally(() => { codexRuntimeReadinessPromise = null; });
  return codexRuntimeReadinessPromise;
}

// Also re-read the account catalog periodically for server-side rollouts.
async function refreshCodexCatalog(onDemand) {
  if (applicationQuitFlushStarted || updateRestartPreparing) return null;
  const fingerprint = () => JSON.stringify([codexSources().key, codexCheckRuntimeKey(),
    stamp(path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "models_cache.json"))]);
  if (!onDemand && fingerprint() === lastCatalogKey && Date.now() - lastCatalogRefreshAt < 10 * 60_000) return null;
  if (!canSwitchCodexRuntime()) return null;
  const readOnly = runtimeSourcesKey === codexSources().key && Boolean(codexClient?.initialized && codexClient.child && !codexClient.child.killed && !codexClient.intentionalClose);
  const result = await runCodexCheckCached({ force: true, readOnly });
  if (!result.connectionOk || runtimeSourcesKey !== codexSources().key) return null;
  lastCatalogKey = fingerprint();
  lastCatalogRefreshAt = Date.now();
  return result;
}

async function resolveCodexInstallerProxyEnvironment() {
  try {
    const rules = await session.defaultSession.resolveProxy(
      "https://github.com/openai/codex/releases/latest"
    );
    const rule = String(rules || "")
      .split(";")
      .map((value) => value.trim())
      .find((value) => value && value.toUpperCase() !== "DIRECT");
    if (!rule) return {};
    const match = rule.match(/^(PROXY|HTTPS?|SOCKS5?)\s+(.+)$/i);
    if (!match || !/^[A-Za-z0-9_.:[\]-]+$/.test(match[2])) return {};
    if (/^SOCKS/i.test(match[1])) {
      return {
        ALL_PROXY: `socks5h://${match[2]}`,
        all_proxy: `socks5h://${match[2]}`
      };
    }
    return {
      HTTPS_PROXY: `http://${match[2]}`,
      HTTP_PROXY: `http://${match[2]}`,
      https_proxy: `http://${match[2]}`,
      http_proxy: `http://${match[2]}`
    };
  } catch {
    return {};
  }
}

function getUpdateService() {
  if (!updateService) {
    updateService = new UpdateService({
      app,
      channelProvider: () => getAppSettings().load().settings.updateChannel
    });
  }
  return updateService;
}

function validCodexWorkspace(candidate) {
  return validateCodexWorkspace({
    candidate,
    demoWorkspace,
    projectsDir,
    settings: getAppSettings().load().settings
  });
}

async function resolveCanonicalEntityWorkspace(request, { repairMissing = false } = {}) {
  const entityRequest = {
    entityType: ["project", "person"].includes(request?.entityType)
      ? request.entityType
      : "",
    recordId: String(request?.recordId || "").trim()
  };
  const mayRepair = repairMissing
    && getAppSettings().load().settings.storageBackend === "local"
    && entityRequest.entityType
    && entityRequest.recordId;
  const result = await resolveEntityWorkspaceWithRecovery({
    request: entityRequest,
    resolveWorkspace: (candidate) => getDomiIntegration().entityWorkspace(candidate),
    validateWorkspace: (candidate) => validCodexWorkspace(candidate),
    reindex: mayRepair
      ? async () => {
          const synced = await serviceCoordinator.run(
            "domi:reindex",
            () => getDomiPluginActivationGate().withStableClient(() => getDomiIntegration().sync({ reindex: true })),
            {
              force: true,
              allowStale: false,
              retries: 0,
              isSuccess: (value) => value?.ok !== false && value?.stale !== true
            }
          );
          serviceCoordinator.invalidate("domi:status");
          serviceCoordinator.invalidate("domi:entity-materials:");
          return synced;
        }
      : undefined
  });
  return {
    ok: result.ok,
    workspacePath: result.workspacePath,
    recovered: Boolean(result.recovered),
    snapshot: result.reindexResult?.snapshot,
    error: result.error
  };
}

function isEntityWorkspace(workspacePath) {
  return workspaceIsEntity({
    workspacePath,
    settings: getAppSettings().load().settings
  });
}

function projectResearchCacheScope(payload, workspacePath) {
  return resolveProjectResearchCacheScope({
    payload,
    workspacePath,
    settings: getAppSettings().load().settings,
    resolveEntityWorkspace: (request) => getDomiIntegration().entityWorkspace(request)
  });
}

function directoryIdentity(directoryPath) {
  try {
    const canonicalPath = fs.realpathSync.native(directoryPath);
    const stat = fs.statSync(canonicalPath);
    if (!stat.isDirectory()) return null;
    return {
      canonicalPath,
      device: String(stat.dev),
      inode: String(stat.ino)
    };
  } catch {
    return null;
  }
}

function sameDirectoryIdentity(left, right) {
  return Boolean(left && right)
    && left.canonicalPath === right.canonicalPath
    && left.device === right.device
    && left.inode === right.inode;
}

function researchCacheWorkspaceIsCurrent(run) {
  const scope = projectResearchCacheScope({
    externalType: run.externalType,
    externalRecordId: run.externalRecordId
  }, run.workspacePath);
  return Boolean(scope.allowed && scope.workspacePath)
    && sameDirectoryIdentity(run.workspaceIdentity, directoryIdentity(scope.workspacePath));
}

function enqueueResearchCacheWrite(operation) {
  const queued = researchCacheWriteQueue
    .catch(() => undefined)
    .then(operation);
  researchCacheWriteQueue = queued.then(() => undefined, () => undefined);
  return queued;
}

function researchCacheNamespace() {
  const settings = getAppSettings().load().settings;
  const backend = settings.storageBackend === "feishu" ? "feishu" : "local";
  const identity = backend === "feishu"
    ? [settings.projectBaseToken, settings.projectTableId, settings.wikiSpaceId]
    : [settings.localRepositoryDir, settings.localDatabasePath];
  const digest = crypto
    .createHash("sha256")
    .update(identity.map((value) => String(value || "")).join("\0"))
    .digest("hex")
    .slice(0, 16);
  return `${backend}-${digest}`;
}

function secureWorkspaceSubdirectory(workspacePath, directoryName) {
  const requested = path.join(workspacePath, directoryName);
  fs.mkdirSync(requested, { recursive: true });
  const verified = stableDescendantRealPath(workspacePath, requested, { allowRoot: false });
  if (!verified) {
    throw new Error(`${directoryName} 目录不是当前工作区内的安全目录。`);
  }
  return verified;
}

function attachmentDirectory(workspacePath) {
  return secureWorkspaceSubdirectory(
    workspacePath,
    isEntityWorkspace(workspacePath) ? "原始材料" : "attachments"
  );
}

function validAttachmentWorkspace(requestedWorkspacePath, entityRequest) {
  const entityType = ["project", "person"].includes(entityRequest?.entityType)
    ? entityRequest.entityType
    : "";
  const recordId = String(entityRequest?.recordId || "").trim();
  if (entityType && recordId) {
    if (getAppSettings().load().settings.storageBackend !== "local") return "";
    return validCodexWorkspace(getDomiIntegration().entityWorkspace({ entityType, recordId })) || "";
  }
  const candidate = validCodexWorkspace(requestedWorkspacePath);
  return candidate && !isEntityWorkspace(candidate) ? candidate : demoWorkspace;
}

function logicalStagingAttachmentName(filePath, sourceNames = []) {
  const name = path.basename(filePath);
  if (!managedStagingAttachment(filePath)) return name;
  // The filename alone cannot prove that leading digits were generated by domi.
  // Only this attachment's persisted original-name metadata may override it.
  const original = Array.isArray(sourceNames) && sourceNames.find((file) =>
    typeof file?.path === "string" && path.resolve(file.path) === path.resolve(filePath)
    && typeof file.name === "string" && file.name && path.basename(file.name) === file.name
    && !/[\\/\u0000]/u.test(file.name) && ![".", ".."].includes(file.name)
  );
  return original ? original.name : name;
}

function managedStagingAttachment(filePath) {
  const parent = path.dirname(path.resolve(String(filePath || "")));
  const stagingRoot = /^import-[A-Za-z0-9]{6}$/u.test(path.basename(parent))
    ? path.dirname(parent) : parent;
  if (path.basename(stagingRoot) !== "attachments") return false;
  return Boolean(stableDescendantRealPath(demoWorkspace, parent, { allowRoot: false })
    || stableDescendantRealPath(projectsDir, parent, { allowRoot: false }));
}

async function discardManagedStagingAttachment(filePath) {
  const resolved = path.resolve(String(filePath || ""));
  if (!managedStagingAttachment(resolved)) {
    return { ok: false, removed: false, error: "该文件不是 domi 本轮管理的暂存附件。" };
  }
  try {
    await fs.promises.unlink(resolved);
    await removeEmptyAttachmentImportDirectory(resolved);
    return { ok: true, removed: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, removed: false };
    return {
      ok: false,
      removed: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function cleanupImportedStagingSources(sourcePaths) {
  let failureCount = 0;
  await Promise.all(sourcePaths.map(async (sourcePath) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.promises.unlink(sourcePath);
        await removeEmptyAttachmentImportDirectory(sourcePath);
        return;
      } catch (error) {
        if (error?.code === "ENOENT") return;
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        failureCount += 1;
      }
    }
  }));
  if (failureCount > 0) {
    // Do not log private file names or paths. The source remains in the
    // application-managed staging area if both bounded cleanup attempts fail.
    appendRuntimeLog("attachment-staging-source-cleanup-failed", { failureCount });
  }
}

async function importLocalFiles(requestedWorkspacePath, requestedPaths, entityRequest, sourceNames = []) {
  ensureDemoWorkspace();
  const workspacePath = validAttachmentWorkspace(requestedWorkspacePath, entityRequest);
  if (!workspacePath) {
    return { ok: false, canceled: false, files: [], error: "没有找到该项目或人物的固定资料目录。" };
  }
  let attachmentsDir;
  try {
    attachmentsDir = attachmentDirectory(workspacePath);
  } catch (error) {
    return { ok: false, canceled: false, files: [], error: error instanceof Error ? error.message : String(error) };
  }

  const sourcePaths = Array.isArray(requestedPaths)
    ? [...new Set(requestedPaths.filter((value) => typeof value === "string" && value.trim()))]
    : [];
  if (sourcePaths.length === 0) {
    return { ok: false, canceled: false, files: [], error: "没有读取到可导入的本地文件。" };
  }

  const createdTargets = [];
  let release;
  try {
    if (isEntityWorkspace(workspacePath)) release = await lockAttachmentBatch(attachmentsDir);
    const files = [];
    const managedStagingSources = [];
    for (const sourcePath of sourcePaths) {
      const resolvedSourcePath = path.resolve(sourcePath);
      const sourceStat = await fs.promises.stat(resolvedSourcePath);
      if (!sourceStat.isFile()) {
        throw new Error(`${path.basename(resolvedSourcePath)} 不是可导入的文件。`);
      }
      attachmentsDir = attachmentDirectory(workspacePath);
      const name = logicalStagingAttachmentName(resolvedSourcePath, sourceNames);
      const targetPath = await writeNamedAttachment({
        directory: attachmentsDir, name, staging: !isEntityWorkspace(workspacePath),
        onCreated: target => createdTargets.push(target),
        write: (target) => fs.promises.copyFile(resolvedSourcePath, target, fs.constants.COPYFILE_EXCL)
      });
      const stat = await fs.promises.stat(targetPath);
      files.push({ name, path: targetPath, size: stat.size });
      if (isEntityWorkspace(workspacePath) && managedStagingAttachment(resolvedSourcePath)) {
        managedStagingSources.push(resolvedSourcePath);
      }
    }
    await cleanupImportedStagingSources(managedStagingSources);
    return { ok: true, canceled: false, files };
  } catch (error) {
    await Promise.allSettled(createdTargets.map(async (targetPath) => {
      await fs.promises.unlink(targetPath);
      await removeEmptyAttachmentImportDirectory(targetPath);
    }));
    return {
      ok: false,
      canceled: false,
      files: [],
      error: error instanceof Error ? error.message : String(error)
    };
  } finally { release?.(); }
}

function sanitizedAttachmentName(candidate, index) {
  const fallback = `clipboard-file-${index + 1}`;
  const baseName = path.basename(typeof candidate === "string" ? candidate.trim() : "") || fallback;
  const sanitized = baseName
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 180);
  return sanitized || fallback;
}

async function importLocalFileData(requestedWorkspacePath, requestedFiles, entityRequest) {
  ensureDemoWorkspace();
  const workspacePath = validAttachmentWorkspace(requestedWorkspacePath, entityRequest);
  if (!workspacePath) {
    return { ok: false, canceled: false, files: [], error: "没有找到该项目或人物的固定资料目录。" };
  }
  let attachmentsDir;
  try {
    attachmentsDir = attachmentDirectory(workspacePath);
  } catch (error) {
    return { ok: false, canceled: false, files: [], error: error instanceof Error ? error.message : String(error) };
  }

  const sourceFiles = Array.isArray(requestedFiles) ? requestedFiles : [];
  if (sourceFiles.length === 0) {
    return { ok: false, canceled: false, files: [], error: "剪贴板中没有可导入的文件。" };
  }

  const createdTargets = [];
  let release;
  try {
    if (isEntityWorkspace(workspacePath)) release = await lockAttachmentBatch(attachmentsDir);
    const files = [];
    for (const [index, sourceFile] of sourceFiles.entries()) {
      const data = sourceFile?.data;
      const bytes = data instanceof ArrayBuffer
        ? Buffer.from(data)
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : null;
      if (!bytes || bytes.length === 0) {
        throw new Error(`${sanitizedAttachmentName(sourceFile?.name, index)} 没有可读取的文件内容。`);
      }
      attachmentsDir = attachmentDirectory(workspacePath);
      const name = sanitizedAttachmentName(sourceFile?.name, index);
      const targetPath = await writeNamedAttachment({
        directory: attachmentsDir, name, staging: !isEntityWorkspace(workspacePath),
        onCreated: target => createdTargets.push(target),
        write: (target) => fs.promises.writeFile(target, bytes, { flag: "wx" })
      });
      const stat = await fs.promises.stat(targetPath);
      files.push({ name, path: targetPath, size: stat.size });
    }
    return { ok: true, canceled: false, files };
  } catch (error) {
    await Promise.allSettled(createdTargets.map(async (targetPath) => {
      await fs.promises.unlink(targetPath);
      await removeEmptyAttachmentImportDirectory(targetPath);
    }));
    return {
      ok: false,
      canceled: false,
      files: [],
      error: error instanceof Error ? error.message : String(error)
    };
  } finally { release?.(); }
}

async function selectLocalFiles(sender, requestedWorkspacePath, entityRequest) {
  const owner = BrowserWindow.fromWebContents(sender);
  const result = await dialog.showOpenDialog(owner, {
    title: "选择投资材料",
    buttonLabel: "添加材料",
    properties: ["openFile", "multiSelections"],
    filters: [
      {
        name: "常用材料",
        extensions: [
          "pdf", "doc", "docx", "xls", "xlsx", "csv", "ppt", "pptx",
          "md", "txt", "json", "png", "jpg", "jpeg", "webp", "heic",
          "mp3", "m4a", "wav", "mp4", "mov"
        ]
      },
      { name: "所有文件", extensions: ["*"] }
    ]
  });

  if (result.canceled) {
    return { ok: true, canceled: true, files: [] };
  }
  return importLocalFiles(requestedWorkspacePath, result.filePaths, entityRequest);
}

function expandHomeDirectory(input) {
  const candidate = String(input || "").trim();
  return candidate.startsWith("~/")
    ? path.join(os.homedir(), candidate.slice(2))
    : candidate;
}

async function selectLocalDirectory(sender, requestedPath) {
  const owner = BrowserWindow.fromWebContents(sender);
  const expandedPath = expandHomeDirectory(requestedPath);
  const defaultPath = expandedPath && fs.existsSync(expandedPath)
    ? expandedPath
    : app.getPath("documents");
  const result = await dialog.showOpenDialog(owner, {
    title: "选择本地资料库目录",
    buttonLabel: "选择目录",
    defaultPath,
    properties: ["openDirectory", "createDirectory"]
  });
  if (result.canceled || !result.filePaths[0]) {
    return { ok: true, canceled: true, path: "" };
  }
  return { ok: true, canceled: false, path: result.filePaths[0] };
}

function currentDocumentLibraryLocation() {
  const settings = getAppSettings().load().settings;
  const location = documentLibraryLocation(settings);
  if (location.initializeStructure) {
    ensureDocumentLibraryStructure(location.rootPath);
  } else if (!fs.existsSync(location.rootPath)) {
    fs.mkdirSync(location.rootPath, { recursive: true });
  }
  return location;
}

function getDocumentSearchService() {
  if (!documentSearchService) {
    documentSearchService = new DocumentSearchService({
      databasePath: path.join(app.getPath("cache"), "domi", "document-search.sqlite3")
    });
  }
  return documentSearchService;
}

function searchDocumentLibrary(request = {}) {
  try {
    const location = currentDocumentLibraryLocation();
    return getDocumentSearchService().search(location.rootPath, {
      query: String(request?.query || ""),
      limit: request?.limit,
      includeTranscripts: request?.includeTranscripts === true
    });
  } catch (error) {
    return {
      ok: false,
      results: [],
      indexing: false,
      indexedCount: 0,
      lastIndexedAt: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function invalidateDocumentLibraryCache() {
  documentLibraryCache = {
    key: "",
    expiresAt: 0,
    snapshot: null
  };
}

function readDocumentLibrary(request = {}) {
  try {
    const location = currentDocumentLibraryLocation();
    const cacheKey = `${path.resolve(location.rootPath)}\0${location.initializeStructure ? "1" : "0"}`;
    if (
      request?.force !== true
      && documentLibraryCache.key === cacheKey
      && documentLibraryCache.expiresAt > Date.now()
      && documentLibraryCache.snapshot
    ) {
      return documentLibraryCache.snapshot;
    }
    const snapshot = {
      ...listDocumentLibrary(location.rootPath),
      structured: location.initializeStructure
    };
    getDocumentSearchService().scheduleIndex(location.rootPath, request?.force === true);
    documentLibraryCache = {
      key: cacheKey,
      expiresAt: Date.now() + DOCUMENT_LIBRARY_CACHE_TTL_MS,
      snapshot
    };
    return snapshot;
  } catch (error) {
    return {
      ok: false,
      rootPath: "",
      rootName: "本地文档库",
      nodes: [],
      documentCount: 0,
      folderCount: 0,
      truncated: false,
      scannedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function createDocumentLibraryItem(request) {
  try {
    const location = currentDocumentLibraryLocation();
    const created = createDocumentLibraryEntry(location.rootPath, request);
    invalidateDocumentLibraryCache();
    return {
      ...created,
      snapshot: readDocumentLibrary({ force: true })
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function openResource(resource) {
  const webResource = normalizeWebResource(resource);
  if (webResource) {
    await shell.openExternal(webResource);
    return { ok: true, target: webResource };
  }

  if (typeof resource !== "string" || !resource.trim()) {
    return { ok: false, error: "资源地址为空。" };
  }

  const target = resource.trim();
  const documentResource = normalizeLocalDocumentResource(target);
  let localPath = documentResource?.path || target;
  if (!documentResource && /^file:\/\//i.test(target)) {
    try {
      localPath = fileURLToPath(target);
    } catch {
      return { ok: false, error: "本地文件地址无效。" };
    }
  }

  try {
    localPath = decodeURIComponent(localPath);
  } catch {
    // Keep the original path when it contains a literal percent sign.
  }

  if (!path.isAbsolute(localPath)) {
    return { ok: false, error: "仅支持网页链接或绝对本地路径。" };
  }

  const resolved = path.normalize(localPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: "本地文件不存在。", target: resolved };
  }

  const error = await shell.openPath(resolved);
  return { ok: !error, error: error || undefined, target: resolved };
}

async function openMarkdownExternally(resource) {
  try {
    const resolved = resolveMarkdownPath(resource);
    const stat = await fs.promises.stat(resolved);
    if (!stat.isFile()) {
      return { ok: false, error: "所选路径不是文件。", target: resolved };
    }

    if (process.platform === "darwin") {
      // Do not use the user's default Markdown association here. Some Markdown
      // applications keep their own file watcher and can crash when the file was
      // just atomically saved by domi. TextEdit is a stable, system-provided
      // external editor and does not share domi's editor or save lifecycle.
      await execFileAsync("/usr/bin/open", ["-a", "TextEdit", resolved], {
        timeout: 8_000,
        windowsHide: true
      });
      return { ok: true, target: resolved, application: "TextEdit" };
    }

    const error = await shell.openPath(resolved);
    return {
      ok: !error,
      error: error || undefined,
      target: resolved,
      application: "default"
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function resolveMarkdownPath(resource, basePath) {
  if (typeof resource !== "string" || !resource.trim()) {
    throw new Error("Markdown 文件地址为空。");
  }

  const documentResource = normalizeLocalDocumentResource(resource);
  if (!documentResource || ![".md", ".markdown"].includes(documentResource.extension)) {
    throw new Error("右侧文档面板仅支持 Markdown 文件。");
  }
  let localPath = documentResource.path;

  if (!path.isAbsolute(localPath)) {
    if (typeof basePath !== "string" || !path.isAbsolute(basePath)) {
      throw new Error("Markdown 文件必须使用绝对路径。");
    }
    localPath = path.resolve(path.dirname(basePath), localPath);
  }

  const resolved = path.normalize(localPath);
  if (!/\.(?:md|markdown)$/i.test(resolved)) {
    throw new Error("右侧文档面板仅支持 Markdown 文件。");
  }
  return resolved;
}

function resolvePdfPath(resource, basePath) {
  if (typeof resource !== "string" || !resource.trim()) {
    throw new Error("PDF 文件地址为空。");
  }

  const documentResource = normalizeLocalDocumentResource(resource);
  if (!documentResource || documentResource.extension !== ".pdf") {
    throw new Error("右侧 PDF 面板仅支持 PDF 文件。");
  }
  let localPath = documentResource.path;

  if (!path.isAbsolute(localPath)) {
    if (typeof basePath !== "string" || !path.isAbsolute(basePath)) {
      throw new Error("PDF 文件必须使用绝对路径。");
    }
    localPath = path.resolve(path.dirname(basePath), localPath);
  }

  const resolved = path.normalize(localPath);
  if (!/\.pdf$/i.test(resolved)) {
    throw new Error("右侧 PDF 面板仅支持 PDF 文件。");
  }
  return resolved;
}

function localAttachmentDisplayName(filePath) {
  return attachmentDisplayName(filePath, {
    managedRoots: [demoWorkspace, projectsDir, currentDocumentLibraryLocation().rootPath]
  });
}

function pdfPreviewUrl(filePath) {
  const token = Buffer.from(filePath, "utf8").toString("base64url");
  return `${pdfProtocol}://local/${token}`;
}

function markdownAssetPreviewUrl(filePath) {
  const token = Buffer.from(filePath, "utf8").toString("base64url");
  return `${markdownAssetProtocol}://local/${token}`;
}

async function readPdfDocument(request) {
  try {
    const resolved = resolvePdfPath(request?.resource, request?.basePath);
    const stat = await fs.promises.stat(resolved);
    if (!stat.isFile()) {
      return { ok: false, error: "所选路径不是文件。" };
    }

    const file = await fs.promises.open(resolved, "r");
    const signature = Buffer.alloc(5);
    try {
      await file.read(signature, 0, signature.length, 0);
    } finally {
      await file.close();
    }
    if (signature.toString("ascii") !== "%PDF-") {
      return { ok: false, error: "文件扩展名为 PDF，但内容不是有效的 PDF 文件。" };
    }

    return {
      ok: true,
      document: {
        path: resolved,
        name: path.basename(resolved),
        displayName: localAttachmentDisplayName(resolved),
        previewUrl: pdfPreviewUrl(resolved),
        size: stat.size,
        mtimeMs: stat.mtimeMs
      }
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function installPdfProtocol() {
  protocol.handle(pdfProtocol, (request) => {
    try {
      const requestUrl = new URL(request.url);
      if (requestUrl.hostname !== "local") {
        return new Response("Not found", { status: 404 });
      }
      const token = requestUrl.pathname.replace(/^\//, "");
      const resolved = resolvePdfPath(Buffer.from(token, "base64url").toString("utf8"));
      return net.fetch(pathToFileURL(resolved).href);
    } catch {
      return new Response("Invalid PDF resource", { status: 400 });
    }
  });
}

function installMarkdownAssetProtocol() {
  protocol.handle(markdownAssetProtocol, async (request) => {
    try {
      const requestUrl = new URL(request.url);
      if (requestUrl.hostname !== "local") {
        return new Response("Not found", { status: 404 });
      }
      const token = requestUrl.pathname.replace(/^\//, "");
      const resolved = fs.realpathSync(Buffer.from(token, "base64url").toString("utf8"));
      if (!allowedMarkdownAssetPaths.has(resolved)) {
        return new Response("Not allowed", { status: 403 });
      }
      const file = await fs.promises.open(resolved, "r");
      const signature = Buffer.alloc(16);
      let bytesRead = 0;
      try {
        ({ bytesRead } = await file.read(signature, 0, signature.length, 0));
      } finally {
        await file.close();
      }
      if (!detectImageMime(signature.subarray(0, bytesRead))) {
        return new Response("Unsupported image", { status: 415 });
      }
      return net.fetch(pathToFileURL(resolved).href);
    } catch {
      return new Response("Invalid image resource", { status: 400 });
    }
  });
}

const documentMirror = require("./local-mirror.cjs");
function localMarkdown(resolved) {
  const settings = getAppSettings().load().settings;
  const root = settings.localRepositoryDir;
  if (settings.storageBackend !== "local" || !documentMirror.enabled(root)) return null;
  const rel = path.relative(root,resolved);
  if (path.isAbsolute(rel) || rel.split(path.sep).some(name => name.startsWith(".")) || !rel.endsWith(".md")) return null;
  const cached = documentMirror.lookup(root,resolved);
  if (cached) return {root,row:cached};
  if (!/(?:^|\/)(?:纪要|研究|投资快评|研究报告)\//.test(rel) || rel.includes("原始材料/")) return null;
  return {root,row:documentMirror.read(root,resolved)};
}
function localMarkdownResult(resolved,row) {
  const size = Buffer.byteLength(row.content);
  if (size > 8*1024*1024) throw Error("Markdown 文件超过 8 MB，暂不在 domi 中打开。");
  return {ok:true, document:{path:resolved,name:path.basename(resolved),
    displayName:localAttachmentDisplayName(resolved), content:row.content, size, mtimeMs:row.mtime, exportState:row.state}};
}
async function readMarkdownDocument(request) {
  try {
    const resolved = resolveMarkdownPath(request?.resource, request?.basePath);
    const local = localMarkdown(resolved);
    if (local) return localMarkdownResult(resolved,local.row);
    const stat = await fs.promises.stat(resolved);
    if (!stat.isFile()) {
      return { ok: false, error: "所选路径不是文件。" };
    }
    if (stat.size > 8 * 1024 * 1024) {
      return { ok: false, error: "Markdown 文件超过 8 MB，暂不在 domi 中打开。" };
    }
    const content = await fs.promises.readFile(resolved, "utf8");
    return {
      ok: true,
      document: {
        path: resolved,
        name: path.basename(resolved),
        displayName: localAttachmentDisplayName(resolved),
        content,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      }
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function saveMarkdownDocument(request) {
  try {
    const resolved = resolveMarkdownPath(request?.path);
    if (typeof request?.content !== "string") {
      return { ok: false, error: "Markdown 内容无效。" };
    }
    if (Buffer.byteLength(request.content, "utf8") > 8 * 1024 * 1024) {
      return { ok: false, error: "Markdown 内容超过 8 MB，无法保存。" };
    }

    const expectedMtimeMs = Number(request.expectedMtimeMs || 0);
    const local = localMarkdown(resolved);
    if (local) {
      if (expectedMtimeMs !== local.row.mtime || local.row.state === "conflict")
        return {ok:false, conflict:true, error:"文档已变化，请核对后再保存。"};
      if (local.row.name === documentMirror.TODO && !require("./domi-integration.cjs").parseTaskLedger(request.content).found)
        return {ok:false,error:"请保留有效的待办数据块。"};
      const row = documentMirror.save(local.root,resolved,request.content,local.row.digest);
      return localMarkdownResult(resolved,row);
    }
    const currentStat = await fs.promises.stat(resolved);
    if (expectedMtimeMs && Math.abs(currentStat.mtimeMs - expectedMtimeMs) > 1) {
      return {
        ok: false,
        conflict: true,
        error: "文件已被 OneDrive 或其他应用修改，请重新载入后再编辑。"
      };
    }

    const temporaryPath = path.join(
      path.dirname(resolved),
      `.${path.basename(resolved)}.domi-${process.pid}-${Date.now()}.tmp`
    );
    try {
      await fs.promises.writeFile(temporaryPath, request.content, {
        encoding: "utf8",
        mode: currentStat.mode
      });
      const latestStat = await fs.promises.stat(resolved);
      if (Math.abs(latestStat.mtimeMs - currentStat.mtimeMs) > 1) {
        return {
          ok: false,
          conflict: true,
          error: "文件在保存期间被 OneDrive 或其他应用修改，请重新载入后再编辑。"
        };
      }
      await fs.promises.rename(temporaryPath, resolved);
    } finally {
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
    const nextStat = await fs.promises.stat(resolved);
    const location = currentDocumentLibraryLocation();
    getDocumentSearchService().updateFile(location.rootPath, resolved);
    return {
      ok: true,
      document: {
        path: resolved,
        name: path.basename(resolved),
        displayName: localAttachmentDisplayName(resolved),
        content: request.content,
        size: nextStat.size,
        mtimeMs: nextStat.mtimeMs
      }
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function resolveMarkdownImagePreview(request) {
  try {
    const rootPath = currentDocumentLibraryLocation().rootPath;
    const resolved = resolveMarkdownImagePath(request?.documentPath, request?.source, { rootPath });
    if (allowedMarkdownAssetPaths.size >= 2_000) allowedMarkdownAssetPaths.clear();
    allowedMarkdownAssetPaths.add(resolved);
    return {
      ok: true,
      previewUrl: markdownAssetPreviewUrl(resolved)
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function saveMarkdownImage(request) {
  try {
    const rootPath = currentDocumentLibraryLocation().rootPath;
    const asset = await savePastedMarkdownImage({ ...request, rootPath });
    const resolved = fs.realpathSync(asset.path);
    if (allowedMarkdownAssetPaths.size >= 2_000) allowedMarkdownAssetPaths.clear();
    allowedMarkdownAssetPaths.add(resolved);
    return {
      ok: true,
      asset: {
        ...asset,
        previewUrl: markdownAssetPreviewUrl(resolved)
      }
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function copyMarkdownDocument(request) {
  try {
    const rootPath = currentDocumentLibraryLocation().rootPath;
    const payload = buildMarkdownClipboardPayload({
      documentPath: request?.documentPath,
      markdown: request?.markdown,
      rootPath
    });
    clipboard.write({
      text: payload.text,
      html: payload.html
    });
    return {
      ok: true,
      imageCount: payload.imageCount,
      missingImageCount: payload.missingImageCount
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function normalizeMarkdownFileName(value, currentPath) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("文件名不能为空。");
  }

  let fileName = value.trim();
  if (fileName === "." || fileName === ".." || /[\/\\\0]/.test(fileName)) {
    throw new Error("文件名不能包含路径或非法字符。");
  }
  if (Buffer.byteLength(fileName, "utf8") > 240) {
    throw new Error("文件名过长，请缩短后再试。");
  }

  let extension = path.extname(fileName);
  if (!extension) {
    extension = path.extname(currentPath) || ".md";
    fileName += extension;
  }
  if (!/^\.(?:md|markdown)$/i.test(extension)) {
    throw new Error("文件名必须以 .md 或 .markdown 结尾。");
  }
  if (!fileName.slice(0, -extension.length).trim()) {
    throw new Error("文件名不能只包含扩展名。");
  }
  return fileName;
}

async function renameMarkdownDocument(request) {
  try {
    const sourcePath = resolveMarkdownPath(request?.path);
    const sourceStat = await fs.promises.stat(sourcePath);
    if (!sourceStat.isFile()) {
      return { ok: false, error: "所选路径不是文件。" };
    }

    const expectedMtimeMs = Number(request?.expectedMtimeMs || 0);
    if (expectedMtimeMs && Math.abs(sourceStat.mtimeMs - expectedMtimeMs) > 1) {
      return {
        ok: false,
        conflict: true,
        error: "文件已被 OneDrive 或其他应用修改，请重新打开后再重命名。"
      };
    }

    const fileName = normalizeMarkdownFileName(request?.name, sourcePath);
    const targetPath = path.join(path.dirname(sourcePath), fileName);
    if (targetPath === sourcePath) {
      return readMarkdownDocument({ resource: sourcePath });
    }

    const caseOnlyRename = sourcePath.toLocaleLowerCase() === targetPath.toLocaleLowerCase();
    if (!caseOnlyRename && fs.existsSync(targetPath)) {
      return { ok: false, error: "当前文件夹中已存在同名文件。" };
    }

    if (caseOnlyRename) {
      const temporaryPath = path.join(
        path.dirname(sourcePath),
        `.${path.basename(sourcePath)}.domi-rename-${process.pid}-${Date.now().toString(36)}`
      );
      await fs.promises.rename(sourcePath, temporaryPath);
      try {
        await fs.promises.rename(temporaryPath, targetPath);
      } catch (error) {
        await fs.promises.rename(temporaryPath, sourcePath).catch(() => undefined);
        throw error;
      }
    } else {
      await fs.promises.rename(sourcePath, targetPath);
    }

    invalidateDocumentLibraryCache();
    return readMarkdownDocument({ resource: targetPath });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

let rendererFlushSequence = 0;
const pendingRendererFlushes = new Map();

function requestRendererFlush(win, reason, timeoutMs = 12_000) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    return Promise.resolve({ ok: true });
  }
  const requestId = `renderer-flush-${process.pid}-${Date.now()}-${++rendererFlushSequence}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRendererFlushes.delete(requestId);
      resolve({ ok: false, error: "保存等待超时。窗口仍保持打开，数据没有被强制丢弃。" });
    }, timeoutMs);
    timer.unref();
    pendingRendererFlushes.set(requestId, {
      senderId: win.webContents.id,
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      }
    });
    win.webContents.send("app:prepare-close", {
      requestId,
      reason,
      runningTaskCount: activeRuns.size
    });
  });
}

ipcMain.on("app:prepare-close-result", (event, result = {}) => {
  const requestId = String(result.requestId || "");
  const pending = pendingRendererFlushes.get(requestId);
  if (!pending || pending.senderId !== event.sender.id) return;
  pendingRendererFlushes.delete(requestId);
  pending.resolve({
    ok: result.ok === true,
    error: boundedRuntimeText(result.error, 1_000)
  });
});

let applicationQuitFlushComplete = false;
let applicationQuitFlushStarted = false;
let updateInstallRequested = false;
let updateInstallAttempt = null;
let updateInstallTimer = null;
let updateRestartPreparing = false;
let updateNativeQuitAccepted = false;
let updateInstallFailureHandler = null;
const UPDATE_INSTALL_IDLE_POLL_MS = 1_000;
const UPDATE_INSTALL_START_TIMEOUT_MS = 3 * 60 * 1_000;

nativeAutoUpdater.on("before-quit-for-update", () => {
  // Squirrel has accepted the verified package and is about to replace the
  // application. Keep the normal quit/renderer recovery handlers out of this
  // dedicated update exit path even if staging took longer than expected.
  updateNativeQuitAccepted = true;
  updateInstallFailureHandler = null;
  updateRestartPreparing = true;
  applicationQuitFlushStarted = true;
  applicationQuitFlushComplete = true;
  appendRuntimeLog("update-native-quit-accepted", {
    version: getUpdateService().snapshot().availableVersion || ""
  });
});

nativeAutoUpdater.on("error", (error) => {
  appendRuntimeLog("update-native-error", {
    message: boundedRuntimeText(error?.message || error, 2_000)
  });
  updateInstallFailureHandler?.(error);
});

function criticalUpdateActivity() {
  const domiOperations = domiIntegration?.criticalOperationSnapshot?.() || { total: 0 };
  const coordinatedOperations = serviceCoordinator.snapshot()
    .filter((entry) => entry.inFlight).length;
  const counts = {
    codex: activeRuns.size,
    codexPreflight: [...startingCodexRunIds].filter((runId) => !activeRuns.has(runId)).length,
    pluginActivation: domiPluginActivationGate?.pending ? 1 : 0,
    pluginReaders: Number(domiPluginActivationGate?.readers || 0),
    postProcessing: pendingRunPostProcessing.size,
    coordinated: coordinatedOperations,
    domi: Number(domiOperations.total || 0)
  };
  return {
    counts,
    total: Object.values(counts).reduce((sum, count) => sum + count, 0)
  };
}

function clearUpdateInstallTimer() {
  if (updateInstallTimer !== null) clearTimeout(updateInstallTimer);
  updateInstallTimer = null;
}

function scheduleUpdateInstallAttempt(delayMs = 0) {
  if (!updateInstallRequested || updateInstallTimer !== null || updateInstallAttempt) return;
  updateInstallTimer = setTimeout(() => {
    updateInstallTimer = null;
    void attemptSafeUpdateInstall();
  }, Math.max(0, delayMs));
  updateInstallTimer.unref?.();
}

function deferUpdateInstall(service, activity) {
  appendRuntimeLog("update-install-deferred", { counts: activity.counts, total: activity.total });
  service.markRestartWaiting(activity.total);
  scheduleUpdateInstallAttempt(UPDATE_INSTALL_IDLE_POLL_MS);
}

async function attemptSafeUpdateInstall() {
  if (!updateInstallRequested || updateInstallAttempt || updateRestartPreparing) return;
  const service = getUpdateService();
  if (service.snapshot().state !== "downloaded") {
    updateInstallRequested = false;
    return;
  }

  updateInstallAttempt = (async () => {
    const beforeFlush = criticalUpdateActivity();
    if (beforeFlush.total > 0) {
      deferUpdateInstall(service, beforeFlush);
      return;
    }

    service.markRestartWaiting(0);
    const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
    const flushResults = await Promise.all(
      windows.map((win) => requestRendererFlush(win, "update-install"))
    );
    const failed = flushResults.find((result) => !result.ok);
    if (failed) {
      appendRuntimeLog("update-renderer-flush-failed", {
        message: boundedRuntimeText(failed.error, 2_000)
      });
      updateInstallRequested = false;
      service.markInstallFailure(
        failed.error || "更新前未能安全保存当前内容，请点击重试。"
      );
      return;
    }

    const afterFlush = criticalUpdateActivity();
    if (afterFlush.total > 0) {
      deferUpdateInstall(service, afterFlush);
      return;
    }

    updateRestartPreparing = true;
    plaudRecallService.close();
    try {
      // Seal the task-start gate for one event-loop turn, then check once more
      // so an IPC request that arrived alongside the update click can finish
      // registering before we commit to a restart.
      await new Promise((resolve) => setImmediate(resolve));
      const sealedActivity = criticalUpdateActivity();
      if (sealedActivity.total > 0) {
        updateRestartPreparing = false;
        deferUpdateInstall(service, sealedActivity);
        return;
      }

      // No operation is cancelled here: reaching this point means every queue
      // is already idle. Stop only the idle PLAUD broker, not the integration
      // itself, so a failed installer can recover without relaunching domi.
      try {
        await domiIntegration?.stopPlaudBackgroundSession("update-install");
        await domiIntegration?.closeIndustryOverviews();
      } catch (error) {
        appendRuntimeLog("update-plaud-shutdown-failed", {
          message: boundedRuntimeText(error?.message || error, 2_000)
        });
      }

      // stopPlaudBackgroundSession is asynchronous. Check the queues once more
      // after it resolves, then arm and commit without another event-loop yield.
      const finalActivity = criticalUpdateActivity();
      if (finalActivity.total > 0) {
        updateRestartPreparing = false;
        deferUpdateInstall(service, finalActivity);
        return;
      }

      const prepared = service.armInstall();
      if (!prepared.ok) {
        appendRuntimeLog("update-install-arm-failed", {
          message: boundedRuntimeText(prepared.error, 2_000)
        });
        updateRestartPreparing = false;
        updateInstallRequested = false;
        service.markInstallFailure(prepared.error || "更新尚未准备完成。");
        return;
      }

      let installQuitWatchdog = null;
      const closeUpdateResources = () => {
        domiPluginActivationGate?.dispose();
        updateInstallFailureHandler = null;
        if (installQuitWatchdog !== null) clearTimeout(installQuitWatchdog);
        installQuitWatchdog = null;
        updateService?.stop();
        try {
          codexClient?.close();
        } catch (error) {
          appendRuntimeLog("update-codex-close-failed", {
            message: boundedRuntimeText(error?.message || error, 2_000)
          });
        }
        try {
          stateStore?.close();
        } catch (error) {
          appendRuntimeLog("update-state-close-failed", {
            message: boundedRuntimeText(error?.message || error, 2_000)
          });
        }
      };
      const restoreAfterInstallFailure = (error) => {
        // A late watchdog must never undo the update-specific quit gate after
        // Squirrel has accepted the package. Doing so lets render-process-gone
        // recovery race the updater and reopen the old application.
        if (updateNativeQuitAccepted) return;
        if (updateInstallFailureHandler === restoreAfterInstallFailure) {
          updateInstallFailureHandler = null;
        }
        if (installQuitWatchdog !== null) clearTimeout(installQuitWatchdog);
        installQuitWatchdog = null;
        app.removeListener("will-quit", closeUpdateResources);
        updateRestartPreparing = false;
        updateInstallRequested = false;
        applicationQuitFlushStarted = false;
        applicationQuitFlushComplete = false;
        appendRuntimeLog("update-install-launch-failed", {
          message: boundedRuntimeText(error?.message || error, 2_000)
        });
        service.markInstallFailure(error || "无法启动更新安装器。");
      };

      // Await backend/tool cleanup while Electron is still alive. will-quit
      // cannot wait for asynchronous descendant cleanup before process exit.
      await codexClient?.close();
      // The renderer is flushed and every critical queue is idle. Mark this as
      // a dedicated update quit before the installer runs so before-quit never
      // opens the ordinary task-interruption confirmation. Resource shutdown is
      // delayed until Electron actually emits will-quit; a launcher failure
      // can reopen the idle Codex backend on the next request.
      applicationQuitFlushStarted = true;
      applicationQuitFlushComplete = true;
      updateNativeQuitAccepted = false;
      updateInstallFailureHandler = restoreAfterInstallFailure;
      app.once("will-quit", closeUpdateResources);
      const committed = service.commitInstall(prepared.candidate, {
        onFailure: restoreAfterInstallFailure
      });
      if (!committed.ok) {
        restoreAfterInstallFailure(committed.error || "无法启动更新安装器。");
        return;
      }

      // commitInstall schedules quitAndInstall on setImmediate. Keep services
      // alive until will-quit proves that Electron accepted the restart.
      updateInstallRequested = false;
      clearUpdateInstallTimer();
      appendRuntimeLog("update-install-committed", {
        version: prepared.candidate.version || "",
        timeoutMs: UPDATE_INSTALL_START_TIMEOUT_MS
      });
      installQuitWatchdog = setTimeout(() => {
        if (updateNativeQuitAccepted) return;
        restoreAfterInstallFailure(
          "更新安装器在 3 分钟内未确认启动。已保留已下载更新和全部本地数据；请确认 domi 位于“应用程序”文件夹后点击重试。"
        );
      }, UPDATE_INSTALL_START_TIMEOUT_MS);
      installQuitWatchdog.unref?.();
    } catch (error) {
      updateInstallFailureHandler = null;
      updateRestartPreparing = false;
      updateInstallRequested = false;
      applicationQuitFlushStarted = false;
      applicationQuitFlushComplete = false;
      service.markInstallFailure(error);
    }
  })().finally(() => {
    updateInstallAttempt = null;
    if (updateInstallRequested && !updateRestartPreparing) {
      scheduleUpdateInstallAttempt(UPDATE_INSTALL_IDLE_POLL_MS);
    }
  });
  return updateInstallAttempt;
}

function requestSafeUpdateInstall() {
  const service = getUpdateService();
  const status = service.snapshot();
  if (status.state !== "downloaded") {
    return { ok: false, status, error: "更新尚未下载完成。" };
  }
  updateNativeQuitAccepted = false;
  updateInstallRequested = true;
  const activity = criticalUpdateActivity();
  appendRuntimeLog("update-install-requested", {
    version: status.availableVersion || "",
    counts: activity.counts,
    total: activity.total
  });
  service.markRestartWaiting(activity.total);
  scheduleUpdateInstallAttempt(activity.total > 0 ? UPDATE_INSTALL_IDLE_POLL_MS : 0);
  return { ok: true, deferred: activity.total > 0, status: service.snapshot() };
}

function createWindow() {
  const appIcon = nativeImage.createFromPath(appIconPath);
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 760,
    title: appName,
    icon: appIcon,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#f6f3ee",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const allowed = app.isPackaged
      ? url.startsWith("file:")
      : url.startsWith("http://127.0.0.1:5173");
    if (!allowed) event.preventDefault();
  });

  let rendererRecoveryAttempts = 0;
  let rendererStableTimer = null;
  let rendererUpdateRecoveryTimer = null;
  let rendererCloseReady = false;
  let rendererClosePending = false;
  let backgroundCloseConfirmed = false;
  const scheduleRendererRecovery = (trigger, baseDelayMs) => {
    if (updateRestartPreparing || applicationQuitFlushComplete) {
      appendRuntimeLog("renderer-reload-suppressed", {
        trigger,
        reason: "update-restart"
      });
      if (rendererUpdateRecoveryTimer === null) {
        const waitForUpdateRestart = () => {
          rendererUpdateRecoveryTimer = null;
          if (win.isDestroyed()) return;
          if (updateRestartPreparing || applicationQuitFlushComplete) {
            rendererUpdateRecoveryTimer = setTimeout(waitForUpdateRestart, 1_000);
            rendererUpdateRecoveryTimer.unref?.();
            return;
          }
          scheduleRendererRecovery(trigger, baseDelayMs);
        };
        rendererUpdateRecoveryTimer = setTimeout(waitForUpdateRestart, 1_000);
        rendererUpdateRecoveryTimer.unref?.();
      }
      return;
    }
    rendererRecoveryAttempts += 1;
    const attempt = rendererRecoveryAttempts;
    if (attempt > 2) {
      appendRuntimeLog("renderer-reload-suppressed", { trigger, attempt });
      return;
    }
    const delayMs = baseDelayMs * attempt;
    appendRuntimeLog("renderer-reload-scheduled", { trigger, attempt, delayMs });
    setTimeout(() => {
      if (win.isDestroyed() || updateRestartPreparing || applicationQuitFlushComplete) return;
      appendRuntimeLog("renderer-reload-started", { trigger, attempt });
      win.webContents.reload();
    }, delayMs).unref();
  };

  win.webContents.on("did-finish-load", () => {
    if (rendererStableTimer) clearTimeout(rendererStableTimer);
    appendRuntimeLog("renderer-loaded", { recoveryAttempts: rendererRecoveryAttempts });
    rendererStableTimer = setTimeout(() => {
      rendererRecoveryAttempts = 0;
      rendererStableTimer = null;
      appendRuntimeLog("renderer-stable");
    }, 60_000);
    rendererStableTimer.unref();
  });
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || win.isDestroyed()) return;
    console.error(`[renderer] 页面加载失败：${errorCode} ${errorDescription}`);
    appendRuntimeLog("renderer-load-failed", {
      errorCode,
      errorDescription: boundedRuntimeText(errorDescription, 1_000),
      url: boundedRuntimeText(_url, 1_000)
    });
    scheduleRendererRecovery("did-fail-load", 800);
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error(`[renderer] 渲染进程退出：${details.reason} (${details.exitCode})`);
    appendRuntimeLog("renderer-process-gone", {
      reason: boundedRuntimeText(details.reason, 120),
      exitCode: Number(details.exitCode || 0)
    });
    if (win.isDestroyed() || details.reason === "clean-exit") return;
    scheduleRendererRecovery("render-process-gone", 1_000);
  });
  win.webContents.on("preload-error", (_event, preloadPath, error) => {
    appendRuntimeLog("renderer-preload-error", {
      preloadPath: boundedRuntimeText(preloadPath, 1_000),
      message: boundedRuntimeText(error?.message || error, 4_000),
      stack: boundedRuntimeText(error?.stack, 8_000)
    });
  });
  win.on("unresponsive", () => {
    if (win.isDestroyed()) return;
    appendRuntimeLog("renderer-unresponsive");
    void dialog.showMessageBox(win, {
      type: "warning",
      title: "domi 暂时无响应",
      message: "界面暂时无响应，后台任务仍会继续运行。",
      detail: "可以等待界面恢复，或重新载入界面并自动恢复正在执行的 Codex 对话。",
      buttons: ["继续等待", "重新载入界面"],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }).then((result) => {
      if (result.response === 1 && !win.isDestroyed()) {
        appendRuntimeLog("renderer-manual-reload", { trigger: "unresponsive-dialog" });
        win.webContents.reload();
      }
    });
  });
  win.on("responsive", () => appendRuntimeLog("renderer-responsive"));
  win.on("focus", () => {
    void getUpdateService().checkIfStale().catch((error) => {
      appendRuntimeLog("update-focus-check-failed", {
        message: boundedRuntimeText(error?.message || error, 1_000)
      });
    });
  });
  win.on("close", (event) => {
    if (rendererCloseReady || applicationQuitFlushComplete) return;
    event.preventDefault();
    if (rendererClosePending) return;
    rendererClosePending = true;
    void (async () => {
      if (activeRuns.size > 0 && !backgroundCloseConfirmed) {
        const choice = await dialog.showMessageBox(win, {
          type: "question",
          title: "任务仍在运行",
          message: `还有 ${activeRuns.size} 个任务正在运行。`,
          detail: "关闭窗口后任务会继续在后台运行；再次打开 domi 可查看进度和结果。",
          buttons: ["保持窗口打开", "关闭窗口并在后台继续"],
          defaultId: 1,
          cancelId: 0,
          noLink: true
        });
        if (choice.response !== 1 || win.isDestroyed()) {
          rendererClosePending = false;
          return;
        }
        backgroundCloseConfirmed = true;
      }
      const result = await requestRendererFlush(win, "window-close");
      rendererClosePending = false;
      if (win.isDestroyed()) return;
      if (!result.ok) {
        await dialog.showMessageBox(win, {
          type: "warning",
          title: "尚未安全保存",
          message: "domi 已阻止关闭窗口。",
          detail: result.error || "请处理页面中的保存错误后再试。",
          buttons: ["返回继续处理"],
          noLink: true
        });
        return;
      }
      rendererCloseReady = true;
      win.close();
    })();
  });
  win.on("closed", () => {
    if (rendererStableTimer) clearTimeout(rendererStableTimer);
    if (rendererUpdateRecoveryTimer) clearTimeout(rendererUpdateRecoveryTimer);
  });

  if (app.isPackaged || process.env.NODE_ENV === "production") {
    win.loadFile(path.join(rootDir, "dist", "index.html"));
  } else {
    win.loadURL("http://127.0.0.1:5173");
  }
}

function publishCodexEvent(sender, runId, payload) {
  if (sender && !sender.isDestroyed()) {
    sender.send("codex:event", { runId, ...payload });
  }
}

function codexUserInputRequestKey(id) {
  return `${typeof id}:${String(id)}`;
}

function rememberResolvedCodexUserInput(id, runId) {
  const key = codexUserInputRequestKey(id);
  resolvedCodexUserInputs.set(key, runId);
  if (resolvedCodexUserInputs.size <= 250) return;
  const oldest = resolvedCodexUserInputs.keys().next().value;
  if (oldest !== undefined) resolvedCodexUserInputs.delete(oldest);
}

function publicCodexUserInputRequest(id, params) {
  return {
    requestId: id,
    threadId: params.threadId,
    turnId: params.turnId,
    itemId: params.itemId,
    questions: params.questions.map((question) => ({
      id: question.id,
      header: question.header,
      question: question.question,
      isOther: question.isOther,
      isSecret: question.isSecret,
      options: question.options
        ? question.options.map((option) => ({ ...option }))
        : null
    })),
    isBlocking: params.isBlocking,
    autoResolutionMs: params.autoResolutionMs
  };
}

function publishCodexUserInputRequest(run, request) {
  publishCodexEvent(run.sender, run.runId, {
    type: "user-input-request",
    threadId: request.threadId,
    turnId: request.turnId,
    request
  });
}

function handleCodexUserInputRequest({ id, params }) {
  params = normalizeCodexRoutingParams(params);
  const run = findActiveRun(params);
  if (!run || run.finished) {
    codexClient?.cancelUserInput(id, "对应的 domi 任务已经结束。");
    return;
  }
  if (run.allowUserInput === false) {
    const answers = Object.fromEntries(params.questions.map((question) => [
      question.id,
      [question.options?.[0]?.label
        || "请按当前证据做安全、可逆的最佳判断；无法判断时跳过写入并标记待审核。"]
    ]));
    const answered = codexClient?.answerUserInput(id, answers);
    if (!answered?.ok) {
      codexClient?.cancelUserInput(id, answered?.error || "后台任务不能等待交互选择。");
    }
    return;
  }
  const request = publicCodexUserInputRequest(id, params);
  run.pendingUserInputs.set(codexUserInputRequestKey(id), request);
  clearTimeout(run.idleTimer);
  run.idleTimer = null;
  publishCodexUserInputRequest(run, request);
}

function handleCodexUserInputRequestClosed({ id, params, reason }) {
  params = normalizeCodexRoutingParams(params);
  const key = codexUserInputRequestKey(id);
  const run = findActiveRun(params);
  if (!run) return;
  run.pendingUserInputs.delete(key);
  rememberResolvedCodexUserInput(id, run.runId);
  if (reason === "answered") {
    publishCodexEvent(run.sender, run.runId, {
      type: "user-input-resolved",
      threadId: params.threadId,
      turnId: params.turnId,
      requestId: id
    });
  }
  if (!run.finished && run.pendingUserInputs.size === 0) {
    armRunIdleTimeout(run);
  }
}

function findActiveRun(params = {}) {
  params = normalizeCodexRoutingParams(params);
  const resolution = resolveCodexActiveRun(activeRuns.values(), params);
  if (resolution.ambiguousCandidates.length > 0) {
    appendRuntimeLog("codex-active-run-routing-ambiguous", {
      threadId: boundedRuntimeText(params.threadId, 240),
      turnId: boundedRuntimeText(params.turnId, 240),
      candidateCount: resolution.ambiguousCandidates.length,
      candidateRunIds: resolution.ambiguousCandidates
        .slice(0, 20)
        .map((run) => boundedRuntimeText(run.runId, 240)),
      candidateTurnIds: resolution.ambiguousCandidates
        .slice(0, 20)
        .map((run) => boundedRuntimeText(run.turnId, 240))
    });
  }
  if (resolution.conflictingCandidates.length > 0) {
    appendRuntimeLog("codex-active-run-routing-conflict", {
      reason: boundedRuntimeText(resolution.rejectionReason, 120),
      threadId: boundedRuntimeText(params.threadId, 240),
      turnId: boundedRuntimeText(params.turnId, 240),
      candidateRunIds: resolution.conflictingCandidates
        .slice(0, 20)
        .map((run) => boundedRuntimeText(run.runId, 240)),
      candidateTurnIds: resolution.conflictingCandidates
        .slice(0, 20)
        .map((run) => boundedRuntimeText(run.turnId, 240))
    });
  }
  return resolution.run;
}

function textFromReasoning(item) {
  const parts = [...(item.summary || []), ...(item.content || [])];
  return parts
    .map((part) => (typeof part === "string" ? part : part?.text || ""))
    .filter(Boolean)
    .join("\n");
}

function describeItem(item) {
  if (!item || typeof item !== "object") {
    return null;
  }

  switch (item.type) {
    case "agentMessage":
      return { kind: "assistant", text: item.text || "" };
    case "reasoning":
      return { kind: "reasoning", text: textFromReasoning(item) || "已完成推理" };
    case "plan":
      return { kind: "todo", text: item.text || "已更新执行计划" };
    case "commandExecution":
      return {
        kind: "command",
        text: item.command || "command",
        detail: item.aggregatedOutput || "",
        status: item.status,
        exitCode: item.exitCode
      };
    case "fileChange":
      return {
        kind: "file",
        text: (item.changes || [])
          .map((change) => `${typeof change.kind === "string" ? change.kind : "更新"} ${change.path}`)
          .join("\n"),
        status: item.status
      };
    case "mcpToolCall":
      return {
        kind: "tool",
        text: `${item.server || "mcp"}:${item.tool || "tool"}`,
        detail: item.error?.message || "",
        status: item.status
      };
    case "dynamicToolCall":
      return {
        kind: "tool",
        text: [item.namespace, item.tool].filter(Boolean).join(":") || "tool",
        status: item.status
      };
    case "collabAgentToolCall":
      return {
        kind: "tool",
        text: `子任务：${item.tool || "agent"}`,
        detail: item.prompt || "",
        status: item.status
      };
    case "webSearch":
      return { kind: "search", text: item.query || "网页搜索" };
    case "imageView":
      return { kind: "file", text: `查看图片 ${item.path || ""}`.trim() };
    case "imageGeneration":
      return { kind: "file", text: item.savedPath || "已生成图片", status: item.status };
    default:
      return null;
  }
}

function armRunIdleTimeout(run) {
  clearTimeout(run.idleTimer);
  if (run.pendingUserInputs?.size > 0) {
    run.idleTimer = null;
    return;
  }
  run.idleTimer = setTimeout(() => {
    if (run.finished || activeRuns.get(run.runId) !== run) return;
    if (run.startOutcomeUnknown) {
      void reconcileCodexTurnStart(run);
      return;
    }
    if (run.plaudWorkflowReserved || run.todoSyncWatchdogProtected) {
      // A failed/accepted interrupt RPC does not prove the remote CLI stopped.
      // Keep ownership until a terminal notification/read confirms completion.
      const retainUntilConfirmed = () => {
        if (run.finished || activeRuns.get(run.runId) !== run) return;
        publishCodexEvent(run.sender, run.runId, { type: "reconnecting", threadId: run.threadId,
          turnId: run.turnId, summary: run.todoSyncWatchdogProtected
            ? "正在确认待办更新是否已停止；确认前不会重复更新"
            : "正在确认录音任务是否已停止；确认前保留 PLAUD 会话，避免重复占用" });
        armRunIdleTimeout(run);
      };
      void stopCodex(run.runId).then(retainUntilConfirmed, retainUntilConfirmed);
      return;
    }
    const error = "Codex 任务长时间没有返回事件，已停止等待。可以在当前对话中继续执行。";
    const interrupt = run.turnId
      ? getCodexClient().request("turn/interrupt", {
          threadId: run.threadId,
          turnId: run.turnId
        }).catch(() => null)
      : Promise.resolve();
    void interrupt.finally(() => finishRun(run, "failed", { error }));
  }, CODEX_RUN_IDLE_TIMEOUT_MS);
  run.idleTimer.unref();
}

function queueRunPostProcessing(run, type, completedAt) {
  if (type !== "completed" || !run.output.trim()) return;
  const archiveGenericOutput = !run.privateOutput
    && !run.externalType
    && !NON_ARCHIVED_WORKFLOWS.has(run.workflowId)
    && !isEntityWorkspace(run.workspacePath || demoWorkspace);
  const updateResearchCache = !run.privateOutput && Boolean(run.researchCache?.identity);
  if (!archiveGenericOutput && !updateResearchCache) return;

  const task = new Promise((resolve) => setImmediate(resolve)).then(async () => {
    const archiveTask = archiveGenericOutput
      ? (async () => {
          const archiveDir = secureWorkspaceSubdirectory(
            run.workspacePath || demoWorkspace,
            "outputs"
          );
          const stamp = new Date(completedAt).toISOString().replace(/[:.]/g, "-");
          await fs.promises.writeFile(
            path.join(archiveDir, `${stamp}-${run.runId}.md`),
            run.output,
            "utf8"
          );
          return true;
        })()
      : Promise.resolve(false);
    const cacheWorkspaceValid = updateResearchCache && researchCacheWorkspaceIsCurrent(run);
    const cacheTask = cacheWorkspaceValid
      ? enqueueResearchCacheWrite(() => updateProjectResearchCache({
            stateStore: getStateStore(),
            preparation: run.researchCache,
            output: run.output,
            appVersion: app.getVersion(),
            completedAt,
            workspacePath: run.researchCache.workspacePath || "",
            sourceThreadId: run.threadId,
            validateWorkspace: () => researchCacheWorkspaceIsCurrent(run)
          }))
      : Promise.resolve({ updated: false });
    const [archiveResult, cacheResult] = await Promise.allSettled([archiveTask, cacheTask]);
    if (archiveResult.status === "rejected") {
        appendRuntimeLog("codex-run-postprocess-failed", {
          stage: "archive",
          message: boundedRuntimeText(archiveResult.reason?.message || archiveResult.reason, 2_000)
        });
    }
    if (cacheResult.status === "rejected") {
      appendRuntimeLog("codex-run-postprocess-failed", {
        stage: "research-cache",
        message: boundedRuntimeText(cacheResult.reason?.message || cacheResult.reason, 2_000)
      });
    }
    const cacheValue = cacheResult.status === "fulfilled" ? cacheResult.value : {};
      appendRuntimeLog("codex-run-postprocess", {
        archived: archiveResult.status === "fulfilled" && archiveResult.value === true,
        cacheUpdated: Boolean(cacheValue.updated),
        cacheFileCount: Number(cacheValue.fileCount || 0),
        cacheSourceCount: Number(cacheValue.sourceCount || 0)
      });
  });
  pendingRunPostProcessing.add(task);
  void task.then(
    () => pendingRunPostProcessing.delete(task),
    () => pendingRunPostProcessing.delete(task)
  );
  return task;
}

function finishRun(run, type, details = {}) {
  if (run.finished) {
    return;
  }
  run.finished = true;
  todoRunWatchdog.clear(run.runId);
  clearTimeout(run.idleTimer);
  clearTimeout(run.reconcileTimer);
  for (const request of run.pendingUserInputs.values()) {
    codexClient?.cancelUserInput(request.requestId, "对应的 domi 任务已经结束。");
  }
  run.pendingUserInputs.clear();
  activeRuns.delete(run.runId);
  // Unsubscribe only after delivery checks/continuations have reached a terminal
  // state. Invalidate the warm-thread shortcut before exposing completion.
  liveCodexThreads.delete(run.threadId);
  codexThreadTurnIds.delete(run.threadId);
  codexThreadSandboxPolicies.delete(run.threadId);
  void codexThreadReclaimer.release(codexClient, run.threadId);
  if (run.plaudWorkflowReserved) {
    run.plaudWorkflowReserved = false;
    getDomiIntegration().releasePlaudWorkflow(run.runId);
  }
  if (!liveCodexThreads.has(run.threadId)) {
    codexThreadTurnIds.delete(run.threadId);
    codexThreadSandboxPolicies.delete(run.threadId);
  }

  const stopped = type === "stopped";
  const awaitingSlidesInput = type === "waiting-input";
  const ok = type === "completed" || stopped || awaitingSlidesInput;
  const usage = run.tokenUsageTracker?.samples > 0
    ? runUsageSnapshot(run.tokenUsageTracker, type === "completed")
    : null;
  const result = {
    ok,
    stopped,
    awaitingSlidesInput,
    runId: run.runId,
    threadId: run.threadId,
    turnId: run.turnId,
    output: run.output,
    error: ok ? "" : details.error || "Codex 执行失败。",
    workspacePath: run.workspacePath || demoWorkspace,
    outputPath: "",
    eventCount: run.eventCount,
    usage
  };
  const finishedAt = Date.now();
  appendRuntimeLog("codex-run-performance", {
    runId: run.runId,
    executionMode: run.executionMode,
    outcome: type,
    preflightMs: Math.max(0, (run.threadReadyAt || finishedAt) - run.acceptedAt),
    turnStartMs: run.turnAcceptedAt
      ? Math.max(0, run.turnAcceptedAt - (run.threadReadyAt || run.acceptedAt))
      : undefined,
    totalMs: Math.max(0, finishedAt - run.acceptedAt),
    eventCount: run.eventCount,
    researchCacheHit: Boolean(run.researchCache?.cacheHit),
    usageScope: usage?.usage_scope || "run_observed",
    usageComplete: usage?.usage_complete === true,
    usageSamples: usage?.usage_samples || 0,
    inputTokens: usage?.input_tokens || 0,
    cachedInputTokens: usage?.cached_input_tokens || 0,
    cacheWriteInputTokens: usage?.cache_write_input_tokens || 0,
    outputTokens: usage?.output_tokens || 0,
    reasoningOutputTokens: usage?.reasoning_output_tokens || 0
  });

  const terminalEvent = {
    type,
    runId: run.runId,
    threadId: run.threadId,
    turnId: run.turnId,
    output: run.privateOutput ? "" : run.output,
    error: result.error,
    outputPath: "",
    eventCount: run.eventCount,
    usage
  };
  terminalRunEvents.set(run.runId, terminalEvent);
  while (terminalRunEvents.size > 32
    || [...terminalRunEvents.values()].reduce((total, event) => total + (event.output?.length || 0), 0) > 2_000_000) {
    terminalRunEvents.delete(terminalRunEvents.keys().next().value);
  }
  publishCodexEvent(run.sender, run.runId, terminalEvent);
  run.resolve(result);
  queueRunPostProcessing(run, type, finishedAt);
  schedulePendingSkillHubCodexReload();
  scheduleIdleCodexRelease();
}

async function completeRunThroughSlidesDeliveryGate(run) {
  if (run.finished) return;
  if (!run.slidesDeliveryPolicy && run.useDomiPlugin && run.workflowId?.startsWith("user-skill:")
    && producedSlides(extractLocalFileLinks(run.output), run.acceptedAt)) {
    run.slidesDeliveryPolicy = "html_pdf";
  }
  const policy = normalizedSlidesDeliveryPolicy(run.slidesDeliveryPolicy);
  if (!policy) {
    finishRun(run, "completed");
    return;
  }
  // A clarification ends this turn, not the deliverable. Do not spend the one
  // repair attempt, archive a question as research, or mark artifact QA passed.
  if (isSlidesInputRequest(run.output)) {
    finishRun(run, "waiting-input");
    return;
  }

  let validation;
  try {
    validation = validateSlidesDeliveryOutput({
      output: run.output,
      deliveryPolicy: policy
    });
  } catch (error) {
    validation = {
      ok: false,
      error: `Slides 交付检查异常：${error instanceof Error ? error.message : String(error)}`
    };
  }
  if (validation.ok) {
    finishRun(run, "completed");
    return;
  }

  if ((run.slidesDeliveryCorrectionAttempts || 0) >= 1) {
    const error = `Slides 交付在一次自动修正后仍未通过质量门：${validation.error} 当前任务需要人工检查，未标记为完成。`;
    appendRuntimeLog("slides-delivery-gate-failed", {
      runId: run.runId,
      policy,
      attempts: run.slidesDeliveryCorrectionAttempts || 0,
      error: boundedRuntimeText(validation.error, 2_000)
    });
    // The model's last answer may claim success. Do not expose that answer as
    // a completed result after the deterministic host gate rejected it.
    run.output = "";
    finishRun(run, "failed", { error });
    return;
  }

  run.slidesDeliveryCorrectionAttempts = (run.slidesDeliveryCorrectionAttempts || 0) + 1;
  run.output = "";
  run.deliveryCorrectionStarting = true;
  clearTimeout(run.idleTimer);
  run.idleTimer = null;
  // The rejected answer may already have arrived as an item/completed event.
  // Explicitly clear it before correction deltas so the renderer cannot append
  // the corrected answer to a stale success claim.
  publishCodexEvent(run.sender, run.runId, {
    type: "assistant-delta",
    threadId: run.threadId,
    turnId: run.turnId,
    output: ""
  });
  publishCodexEvent(run.sender, run.runId, {
    type: "stderr",
    threadId: run.threadId,
    turnId: run.turnId,
    text: `Slides 交付质量门未通过，正在进行唯一一次自动修正：${validation.error}`
  });
  appendRuntimeLog("slides-delivery-gate-correction", {
    runId: run.runId,
    policy,
    error: boundedRuntimeText(validation.error, 2_000)
  });
  armRunIdleTimeout(run);

  try {
    prepareCodexRunForNextTurn(run);
    run.deliveryGatePending = false;
    const response = await requestCodexTurn(
      getCodexClient(),
      {
        threadId: run.threadId,
        ...(run.turnParameters || {}),
        cwd: run.workspacePath || demoWorkspace,
        approvalPolicy: "never"
      },
      slidesDeliveryCorrectionPrompt(policy, validation.error),
      "",
      {
        onCompatibility: ({ message }) => publishCodexEvent(run.sender, run.runId, {
          type: "compatibility",
          threadId: run.threadId,
          summary: message
        })
      }
    );
    if (run.finished) return;
    if (!bindCodexRunToTurn(run, response.turn.id)) return;
    run.turnAcceptedAt = Date.now();
    run.deliveryCorrectionStarting = false;
    run.deliveryGatePending = false;
    armRunIdleTimeout(run);
  } catch (error) {
    if (run.finished) return;
    run.deliveryCorrectionStarting = false;
    run.deliveryGatePending = false;
    run.output = "";
    finishRun(run, "failed", {
      error: `Slides 交付未通过质量门，且自动修正无法启动：${error instanceof Error ? error.message : String(error)} 当前任务需要人工检查，未标记为完成。`
    });
  }
}

function prepareCodexConnectionMaintenance(blockedError) {
  const { background, foreground } = partitionCodexRuns(activeRuns.values());
  if (foreground.length > 0 || startingCodexRunIds.size > 0) {
    return {
      ok: false,
      error: blockedError
    };
  }
  for (const run of background) {
    finishRun(run, "stopped");
  }
  return {
    ok: true,
    pausedBackgroundRuns: background.length
  };
}

function handleCodexNotification(method, params) {
  params = normalizeCodexRoutingParams(params);
  const run = findActiveRun(params);
  if (!run) {
    return;
  }
  const wasUnbound = !run.turnId;
  if (!run.turnId && params.turnId) bindCodexRunToTurn(run, params.turnId);
  if (run.turnId) {
    const knownTurns = codexThreadTurnIds.get(run.threadId) || new Set();
    knownTurns.add(run.turnId);
    codexThreadTurnIds.set(run.threadId, knownTurns);
    run.startOutcomeUnknown = false;
    markRunMaterialIndexInjected(run);
    clearTimeout(run.reconcileTimer);
    if (wasUnbound && run.stopRequested && method !== "turn/completed") {
      void stopCodex(run.runId);
    }
  }

  run.eventCount += 1;
  armRunIdleTimeout(run);

  const markConnectionRecovered = () => {
    if (!run.connectionRecoveryActive) return;
    run.connectionRecoveryActive = false;
    publishCodexEvent(run.sender, run.runId, {
      type: "reconnected",
      threadId: run.threadId,
      turnId: run.turnId,
      summary: "连接已恢复，任务继续执行"
    });
  };

  if (method === "turn/started") {
    markConnectionRecovered();
    run.turnId = params.turnId || run.turnId;
    if (run.deliveryCorrectionStarting) {
      run.deliveryCorrectionStarting = false;
      run.deliveryGatePending = false;
    }
    publishCodexEvent(run.sender, run.runId, {
      type: "started",
      threadId: run.threadId,
      turnId: run.turnId,
      summary: "Codex 已开始执行"
    });
    return;
  }

  if (method === "item/agentMessage/delta") {
    markConnectionRecovered();
    run.output += params.delta || "";
    publishCodexEvent(run.sender, run.runId, {
      type: "assistant-delta",
      threadId: run.threadId,
      turnId: run.turnId,
      text: params.delta || ""
    });
    return;
  }

  if (method === "thread/tokenUsage/updated") {
    markConnectionRecovered();
    observeThreadTokenUsage(run.tokenUsageTracker, params.tokenUsage);
    return;
  }

  if (method === "rawResponse/completed") {
    markConnectionRecovered();
    observeRawResponseUsage(run.tokenUsageTracker, params.usage);
    return;
  }

  if (method === "item/started" || method === "item/completed") {
    markConnectionRecovered();
    const item = describeItem(params.item);
    if (method === "item/completed" && params.item?.type === "agentMessage") {
      run.output = params.item.text || run.output;
    }
    if (item) {
      publishCodexEvent(run.sender, run.runId, {
        type: "json",
        threadId: run.threadId,
        turnId: run.turnId,
        event: {
          type: method,
          item: params.item
        },
        item
      });
    }
    return;
  }

  if (method === "error") {
    const reconnect = codexReconnectNotice(params);
    if (reconnect) {
      run.connectionRecoveryActive = true;
      publishCodexEvent(run.sender, run.runId, {
        type: "reconnecting",
        threadId: run.threadId,
        turnId: run.turnId,
        summary: reconnect.summary,
        attempt: reconnect.attempt,
        total: reconnect.total
      });
      return;
    }
    const message = params.error?.message || params.message || "Codex 执行出错。";
    publishCodexEvent(run.sender, run.runId, {
      type: "json",
      threadId: run.threadId,
      turnId: run.turnId,
      event: {
        type: "turn.failed",
        error: { message }
      }
    });
    return;
  }

  if (method === "turn/completed") {
    run.turnId = params.turnId || run.turnId;
    const status = classifyCodexTurnStatus(params.turn?.status);
    if (run.stopRequested) {
      finishRun(run, "stopped");
    } else if (status === "completed") {
      markConnectionRecovered();
      if (run.deliveryGatePending) return;
      run.deliveryGatePending = true;
      clearTimeout(run.idleTimer);
      run.idleTimer = null;
      void completeRunThroughSlidesDeliveryGate(run);
    } else if (status === "stopped") {
      markConnectionRecovered();
      finishRun(run, "stopped");
    } else {
      finishRun(run, "failed", {
        error: params.turn?.error?.message || "Codex turn 执行失败。"
      });
    }
  }
}

function failAllRuns(error) {
  for (const run of [...activeRuns.values()]) {
    finishRun(run, "failed", { error: error.message });
  }
}

function getCodexClient() {
  if (!codexClient) {
    const client = new CodexAppServer({
      cwd: demoWorkspace,
      version: app.getVersion(),
      runtimeProvider: async () => {
        const runtime = await getPreparedCodexRuntime();
        client.networkFingerprint = runtime.networkFingerprint;
        return runtime;
      },
      onNotification: handleCodexNotification,
      onUserInputRequest: handleCodexUserInputRequest,
      onUserInputRequestClosed: handleCodexUserInputRequestClosed,
      onLog: (text) => {
        if (process.env.NODE_ENV !== "production") {
          process.stderr.write(`[codex app-server] ${text}`);
        }
      },
      onExit: ({ error, intentional }) => {
        if (codexClient !== client) return;
        liveCodexThreads.clear();
        codexThreadTurnIds.clear();
        codexThreadSandboxPolicies.clear();
        if (!intentional) {
          failAllRuns(error);
        }
      }
    });
    codexClient = client;
  }
  return codexClient;
}

function resetCodexClient() {
  clearTimeout(codexIdleReleaseTimer);
  codexIdleReleaseTimer = null;
  // Preserve queued upgrades across skill/network reloads. The activation
  // gate rejects an obsolete runtime before resuming its deferred request.
  codexNetworkReloadPending = false;
  codexCheckGeneration += 1;
  codexClient?.close();
  codexClient = null;
  liveCodexThreads.clear();
  codexThreadTurnIds.clear();
  codexThreadSandboxPolicies.clear();
  resolvedCodexUserInputs.clear();
  serviceCoordinator.invalidate("codex:check");
}

function scheduleIdleCodexRelease() {
  clearTimeout(codexIdleReleaseTimer);
  const client = codexClient;
  if (!client || activeRuns.size || startingCodexRunIds.size) return;
  codexIdleReleaseTimer = setTimeout(() => {
    codexIdleReleaseTimer = null;
    if (codexClient !== client || activeRuns.size || startingCodexRunIds.size) return;
    if (client.pending.size || pendingRunPostProcessing.size || codexThreadReclaimer.pending.size) {
      scheduleIdleCodexRelease();
      return;
    }
    // Also retire subagent/tool sessions owned by this backend. Persisted
    // conversations are resumed by ID on demand, never archived or deleted.
    resetCodexClient();
    appendRuntimeLog("codex-idle-resources-released");
  }, 30_000);
  codexIdleReleaseTimer.unref();
}

function schedulePendingSkillHubCodexReload() {
  if ((!skillHubCodexReloadPending && !codexNetworkReloadPending) || !codexClientIdleForSkillReload(activeRuns, startingCodexRunIds)) return;
  setImmediate(() => {
    if ((!skillHubCodexReloadPending && !codexNetworkReloadPending) || !codexClientIdleForSkillReload(activeRuns, startingCodexRunIds)) return;
    skillHubCodexReloadPending = false;
    resetCodexClient();
  });
}

function activateImportedSkillsWhenSafe() {
  if (!codexClientIdleForSkillReload(activeRuns, startingCodexRunIds)) {
    skillHubCodexReloadPending = true;
    return "after-current-tasks";
  }
  skillHubCodexReloadPending = false;
  resetCodexClient();
  return "next-task";
}

function throwIfCodexCheckAborted(signal) {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("Codex 连接测试已取消。");
  error.code = "DOMI_CODEX_CONNECTION_TEST_CANCELLED";
  throw error;
}

function codexCheckTimeout(deadlineAt, maximumMs) {
  if (!Number.isFinite(deadlineAt)) return maximumMs;
  return Math.max(1, Math.min(maximumMs, deadlineAt - Date.now()));
}

function codexCheckRuntimeKey(runtime = getCodexRuntime()) {
  return crypto.createHash("sha256").update(JSON.stringify([
    runtime.codexPath, runtime.authMode, runtime.apiBaseUrl, runtime.defaultModel, runtime.args, runtime.hasApiKey
  ])).digest("hex").slice(0, 24);
}

async function runCodexCheck({ signal, deadlineAt = Number.POSITIVE_INFINITY, readOnly = false, readLease = false } = {}) {
  if (readOnly && !readLease) {
    return getDomiPluginActivationGate().withStableClient(
      () => runCodexCheck({ signal, deadlineAt, readOnly: true, readLease: true }),
      { allowFailedActivation: true }
    );
  }
  const startedAt = Date.now();
  throwIfCodexCheckAborted(signal);
  if (!readOnly) {
    ensureDemoWorkspace();
    await ensureCodexRuntimeReady();
  }
  throwIfCodexCheckAborted(signal);
  const runtimeReadyAt = Date.now();
  const loaded = getAppSettings().load();
  let detectedPath = "";
  let detectedVersion = "";
  let checkStage = "runtime/resolve";
  let pluginSetup = null;
  const diagnosticWarnings = [];
  let runtime = {
    authMode: "chatgpt",
    providerLabel: "个人 ChatGPT",
    apiBaseUrl: "",
    hasApiKey: false,
    codexPath: loaded.settings.codexPath,
    env: {}
  };
  try {
    checkStage = "network";
    runtime = readOnly ? getCodexRuntime() : await getPreparedCodexRuntime({ refresh: true });
    throwIfCodexCheckAborted(signal);
    if (!readOnly && codexClient?.initialized && codexClient.networkFingerprint !== runtime.networkFingerprint) {
      if (codexClientIdleForSkillReload(activeRuns, startingCodexRunIds)) resetCodexClient();
      else codexNetworkReloadPending = true;
    }
    checkStage = "runtime/resolve";
    const runtimeKey = codexCheckRuntimeKey(runtime);
    const binary = resolveCodexBinary(runtime.codexPath);
    detectedPath = binary;
    const environment = codexEnvironment(runtime.env);
    const pluginRequest = {
      binary,
      env: environment,
      runtimeKey,
      enabled: app.isPackaged || process.env.DOMI_INSTALL_BUNDLED_PLUGIN === "1"
    };
    const pluginSetupPromise = (readOnly
      ? Promise.resolve().then(() => getDomiPluginManager({ readOnly: true }).checkInstalled(pluginRequest))
      : getDomiPluginActivationGate().ensureWhenIdle(pluginRequest))
      .catch(pluginCheckFailure);
    const [versionSettlement, pluginSettlement] = await Promise.allSettled([
      execFileAsync(binary, ["--version"], {
        env: environment,
        timeout: codexCheckTimeout(deadlineAt, CODEX_VERSION_CHECK_TIMEOUT_MS),
        signal
      }),
      pluginSetupPromise
    ]);
    // Promise.allSettled is intentional: after cancellation we keep the
    // connection-test single-flight slot until every already-started check has
    // drained, so no detached plugin operation can race the next attempt.
    throwIfCodexCheckAborted(signal);
    if (versionSettlement.status === "rejected") {
      diagnosticWarnings.push("Codex 版本信息暂未读取到。");
      appendRuntimeLog("codex-check-diagnostic", {
        ...codexCheckFailureDetails(versionSettlement.reason, "runtime/version"), readOnly
      });
    } else {
      detectedVersion = String(versionSettlement.value.stdout || "").trim();
    }
    pluginSetup = pluginSettlement.status === "fulfilled"
      ? pluginSettlement.value : pluginCheckFailure(pluginSettlement.reason);
    // Keep registry verification and the local transport probe under one
    // lease. A queued upgrade must not reset the client halfway through them.
    return await getDomiPluginActivationGate().withStableClient(async () => {
      if (pluginSetup.deferred) {
        // A source manifest on disk does not prove Codex enabled the plugin.
        // Busy/manual checks verify the registry without activating or resetting.
        const verified = await getDomiPluginManager({ readOnly: true })
          .checkInstalled(pluginRequest).catch(pluginCheckFailure);
        pluginSetup = verified.ok
          ? { ...verified, deferred: true, status: "deferred", reason: "active-tasks" }
          : getDomiPluginActivationGate().deferredRequest
            ? { ...verified, deferred: true, status: "deferred", reason: "activation-pending",
                error: "domi 组件将在当前后台操作结束后自动更新。" }
            : verified;
      }
      if (pluginSetup.ok === false) {
        if (!pluginSetup.status) pluginSetup.status = "missing";
        diagnosticWarnings.push(pluginSetup.error || "domi 插件状态暂未确认。");
        if (pluginSetup.diagnostic) appendRuntimeLog("codex-check-diagnostic", {
          ...pluginSetup.diagnostic, readOnly
        });
      }
      const pluginReadyAt = Date.now();
      throwIfCodexCheckAborted(signal);
      if (runtimeKey !== codexCheckRuntimeKey()) {
        const error = new Error("连接配置已变更，请重新检查。");
        error.code = "DOMI_CODEX_CHECK_SUPERSEDED";
        throw error;
      }
      checkStage = "app-server/health";
      const healthGeneration = codexCheckGeneration;
      const client = readOnly ? codexClient : getCodexClient();
      if (readOnly && (!client?.initialized || !client.child || client.child.killed || client.intentionalClose)) {
        const error = new Error("尚无可供只读复查的 Codex 连接。");
        error.code = "DOMI_CODEX_NO_LIVE_CONNECTION";
        throw error;
      }
      const healthTimeoutMs = codexCheckTimeout(deadlineAt, CODEX_HEALTH_REQUEST_TIMEOUT_MS);
      const healthSettlements = await Promise.allSettled([
        runtime.authMode === "chatgpt"
          ? client.request("account/read", { refreshToken: false }, {
              timeoutMs: healthTimeoutMs
            })
          : Promise.resolve({ account: null, requiresOpenaiAuth: false }),
        visibleModels(client, healthTimeoutMs),
        client.request("config/read", { includeLayers: false }, {
          timeoutMs: healthTimeoutMs
        })
      ]);
      throwIfCodexCheckAborted(signal);
      if (healthGeneration !== codexCheckGeneration || runtimeKey !== codexCheckRuntimeKey()) {
        const error = new Error("连接配置已变更，请重新检查。");
        error.code = "DOMI_CODEX_CHECK_SUPERSEDED";
        throw error;
      }
      const rejectedHealthIndex = healthSettlements.findIndex((result) => result.status === "rejected");
      if (rejectedHealthIndex >= 0) {
        const error = healthSettlements[rejectedHealthIndex].reason;
        if (error && typeof error === "object") {
          error.domiCheckStage = ["account/read", "model/list", "config/read"][rejectedHealthIndex];
        }
        throw error;
      }
      const [accountResult, modelResult, configResult] = healthSettlements.map((result) => result.value);
      const account = accountResult?.account || null;
      const config = configResult?.config || {};
      const requiresOpenaiAuth = runtime.authMode === "chatgpt"
        && Boolean(accountResult?.requiresOpenaiAuth);
      const authenticated = isSelectedCodexConnectionReady({
        authMode: runtime.authMode,
        requiresOpenaiAuth,
        account,
        relayCredentialStored: runtime.hasApiKey
      });

      const result = {
        ok: authenticated && pluginSetup.ok !== false,
        connectionOk: authenticated,
        diagnosticWarnings,
        network: codexNetworkDiagnostic,
        path: binary,
        version: detectedVersion,
        transport: "app-server",
        workspacePath: demoWorkspace,
        account,
        authMode: runtime.authMode,
        providerLabel: runtime.authMode === "chatgpt" && !requiresOpenaiAuth && !account ? "已有 Codex 连接" : runtime.providerLabel,
        apiBaseUrl: runtime.apiBaseUrl,
        credentialStored: Boolean(account || runtime.hasApiKey || !requiresOpenaiAuth),
        requiresOpenaiAuth,
        configuredModel: config.model || "",
        configuredReasoningEffort: config.model_reasoning_effort || "medium",
        configuredServiceTier: config.service_tier || "standard",
        pluginSetup,
        models: (modelResult?.data || []).map((item) => ({
          id: item.id || item.model,
          name: item.displayName || item.model || item.id,
          description: item.description || "",
          isDefault: Boolean(item.isDefault),
          defaultReasoningEffort: item.defaultReasoningEffort || "medium",
          supportedReasoningEfforts: (item.supportedReasoningEfforts || []).map((option) => ({
            id: option.reasoningEffort,
            description: option.description || ""
          })),
          serviceTiers: (item.serviceTiers || []).map((tier) => ({
            id: tier.id,
            name: tier.name,
            description: tier.description || ""
          }))
        })),
        error: !authenticated
          ? runtime.authMode === "relay"
            ? "中转站凭据未就绪，请重新保存配置并测试；无需登录 ChatGPT。"
            : "请先登录 ChatGPT Codex。"
          : pluginSetup.ok === false
            ? pluginSetup.error || "domi 插件尚未就绪，请重新检查连接。"
            : ""
      };
      appendRuntimeLog("codex-check-performance", {
        outcome: result.ok ? "ready" : "not-ready",
        connectionOk: authenticated,
        pluginStatus: pluginSetup.status || (pluginSetup.ok ? "ready" : "check-failed"),
        pluginReason: pluginSetup.reason || "",
        pluginVersion: pluginSetup.version || "",
        bundledPluginVersion: pluginSetup.bundledVersion || "",
        readOnly,
        runtimeMs: runtimeReadyAt - startedAt,
        pluginMs: pluginReadyAt - runtimeReadyAt,
        appServerMs: Date.now() - pluginReadyAt,
        totalMs: Date.now() - startedAt
      });
      return result;
    }, { allowFailedActivation: true });
  } catch (error) {
    throwIfCodexCheckAborted(signal);
    appendRuntimeLog("codex-check-performance", {
      outcome: "failed",
      runtimeMs: runtimeReadyAt - startedAt,
      totalMs: Date.now() - startedAt,
      readOnly,
      ...codexCheckFailureDetails(error, checkStage)
    });
    return {
      ok: false,
      connectionOk: false,
      diagnosticWarnings,
      path: detectedPath,
      version: detectedVersion,
      transport: "app-server",
      workspacePath: demoWorkspace,
      account: null,
      authMode: runtime.authMode,
      providerLabel: runtime.providerLabel,
      apiBaseUrl: runtime.apiBaseUrl,
      credentialStored: Boolean(runtime.hasApiKey),
      requiresOpenaiAuth: false,
      configuredModel: "",
      configuredReasoningEffort: "medium",
      configuredServiceTier: "standard",
      pluginSetup,
      models: [],
      diagnosticCode: error?.code,
      stage: checkStage,
      network: codexNetworkDiagnostic,
      error: error?.code === "DOMI_CODEX_NETWORK_CONFIGURATION"
        ? error.message
        : error?.code === "DOMI_CODEX_CHECK_SUPERSEDED"
        ? "连接配置已变更，请重新检查。"
        : checkStage === "app-server/health"
          ? "暂时无法确认 Codex 连接，请稍后重试。"
          : "Codex Runtime 暂未就绪，请在设置中检查运行环境。"
    };
  }
}

function runCodexCheckCached(request = {}) {
  const readOnly = request?.readOnly === true;
  const key = `codex:check:${readOnly ? "read-only" : "setup"}:${codexCheckGeneration}:${codexCheckRuntimeKey()}`;
  return serviceCoordinator.run(
    key,
    () => runCodexCheck({ readOnly }),
    {
      ttlMs: CODEX_CHECK_CACHE_TTL_MS,
      ttlForValue: (value) => value?.ok ? CODEX_CHECK_CACHE_TTL_MS : 5_000,
      retries: 0,
      force: request?.force === true,
      allowStale: false
    }
  );
}

function codexThreadRuntimeKey(workspacePath, sandbox) {
  return `${path.resolve(workspacePath)}\u0000${sandbox}`;
}

function rememberCodexThreadSandbox(threadId, response, workspacePath) {
  const policy = response?.sandbox;
  if (!policy || typeof policy !== "object" || !["readOnly", "workspaceWrite", "dangerFullAccess"].includes(policy.type)) return;
  codexThreadSandboxPolicies.set(threadId, {
    policy: { ...policy, ...(Array.isArray(policy.writableRoots) ? { writableRoots: [...policy.writableRoots] } : {}) },
    cwd: path.resolve(response.cwd || workspacePath)
  });
}

function codexTurnSandboxPolicy(sandbox, workspacePath, threadId, offline = false) {
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  const known = codexThreadSandboxPolicies.get(threadId);
  const type = sandbox === "read-only" ? "readOnly" : sandbox === "workspace-write" ? "workspaceWrite" : "";
  if (!type) throw new Error("无法确认本轮 Codex 权限范围。");
  // Preserve the effective policy returned by Codex, including user-configured
  // network access and extra roots. A different mode never inherits old grants.
  const policy = known?.policy?.type === type ? known.policy : null;
  const networkAccess = !offline && policy?.networkAccess === true;
  if (type === "readOnly") return { type, networkAccess };
  const cwd = path.resolve(workspacePath);
  const writableRoots = (Array.isArray(policy?.writableRoots) ? policy.writableRoots : [])
    .filter(root => typeof root === "string" && path.isAbsolute(root))
    .map(root => path.resolve(root) === known.cwd ? cwd : path.resolve(root));
  return {
    type, writableRoots: [...new Set([cwd, ...writableRoots])], networkAccess,
    ...(typeof policy?.excludeSlashTmp === "boolean" ? { excludeSlashTmp: policy.excludeSlashTmp } : {}),
    ...(typeof policy?.excludeTmpdirEnvVar === "boolean" ? { excludeTmpdirEnvVar: policy.excludeTmpdirEnvVar } : {})
  };
}

async function readCodexThreadTurnHeaders(client, threadId, deadlineAt = Date.now() + 10_000) {
  const turns = [];
  const turnIds = new Set();
  const cursors = new Set();
  let cursor = null;
  do {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0 || cursors.size >= 200) throw new Error("原对话状态读取尚未完成。");
    const page = await client.request("thread/turns/list", {
      threadId, cursor, limit: 100, sortDirection: "desc", itemsView: "notLoaded"
    }, { timeoutMs: Math.min(5_000, remaining) });
    if (!Array.isArray(page?.data) || !Object.hasOwn(page, "nextCursor")) {
      throw new Error("Codex 未返回可核验的原对话状态。");
    }
    for (const turn of page.data) {
      if (typeof turn?.id !== "string" || !turn.id || turnIds.has(turn.id)) {
        throw new Error("Codex 返回的对话轮次标识无效。");
      }
      turnIds.add(turn.id);
      turns.push(turn);
    }
    cursor = page.nextCursor;
    if (cursor !== null && (!page.data.length || typeof cursor !== "string" || !cursor || cursors.has(cursor))) {
      throw new Error("Codex 返回的对话分页状态无效。");
    }
    if (cursor) cursors.add(cursor);
  } while (cursor !== null);
  return turns;
}

async function verifyCodexThreadIdle(client, threadId, deadlineAt) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new Error("原对话状态读取尚未完成。");
  const response = await client.request("thread/read", { threadId, includeTurns: false }, {
    timeoutMs: Math.min(5_000, remaining)
  });
  if (response?.thread?.id !== threadId || response.thread.status?.type !== "idle") {
    throw new Error("尚未确认原对话已恢复且处于空闲状态，请稍后重试。");
  }
}

async function resolveThread(client, payload, workspacePath, sandbox) {
  // A fast follow-up must not race a terminal turn's unsubscribe request.
  if (payload.threadId) await codexThreadReclaimer.wait(payload.threadId);
  const model = payload.model && payload.model !== "default" ? payload.model : undefined;
  const effort = payload.reasoningEffort && payload.reasoningEffort !== "default"
    ? payload.reasoningEffort
    : undefined;
  const serviceTier = payload.serviceTier === "standard"
    ? null
    : payload.serviceTier && payload.serviceTier !== "default"
      ? payload.serviceTier
      : undefined;
  if (payload.threadId && payload.ephemeral !== true) {
    const runtimeKey = codexThreadRuntimeKey(workspacePath, sandbox);
    // A loaded conversation belongs to the App Server, not its previous cwd.
    // turn/start applies the current directory and permissions for every turn.
    // Re-resuming a loaded, large conversation needlessly hydrates its history.
    if (liveCodexThreads.has(payload.threadId) && codexThreadTurnIds.has(payload.threadId)) {
      appendRuntimeLog("codex-thread-continuity", {
        outcome: "reused", contextChanged: liveCodexThreads.get(payload.threadId) !== runtimeKey
      });
      liveCodexThreads.set(payload.threadId, runtimeKey);
      return payload.threadId;
    }
    const startedAt = Date.now();
    let stage = "resume";
    let recovered = false;
    let resumed;
    try {
      try {
        resumed = await client.request("thread/resume", {
          threadId: payload.threadId,
          model,
          serviceTier,
          config: effort ? { model_reasoning_effort: effort } : undefined,
          cwd: workspacePath,
          runtimeWorkspaceRoots: [workspacePath],
          approvalPolicy: "never",
          sandbox,
          excludeTurns: true
        });
        if (resumed?.thread?.id !== payload.threadId) {
          throw new Error("Codex 返回的对话标识与原对话不一致。");
        }
      } catch (error) {
        if (error?.code !== "DOMI_CODEX_REQUEST_TIMEOUT" || error?.requestSent !== true) throw error;
        // A timed-out response is not evidence that resume failed. Verify the
        // exact loaded/idle conversation, without resuming or submitting again.
        stage = "resume-reconcile";
        recovered = true;
      }
      const deadlineAt = Date.now() + 10_000;
      if (recovered) await verifyCodexThreadIdle(client, payload.threadId, deadlineAt);
      stage = "turn-baseline";
      const turns = await readCodexThreadTurnHeaders(client, payload.threadId, deadlineAt);
      if (turns.some((turn) => !["completed", "failed", "stopped"].includes(classifyCodexTurnStatus(turn.status)))) {
        throw new Error("原对话仍有任务运行，请先恢复或停止该任务。");
      }
      // Check again after pagination so a remote turn that started during the
      // read cannot be mistaken for a safe continuation after a lost response.
      if (recovered) await verifyCodexThreadIdle(client, payload.threadId, deadlineAt);
      codexThreadTurnIds.set(payload.threadId, new Set(turns.map((turn) => turn.id)));
      liveCodexThreads.set(payload.threadId, runtimeKey);
      if (resumed) rememberCodexThreadSandbox(payload.threadId, resumed, workspacePath);
      appendRuntimeLog("codex-thread-continuity", {
        outcome: recovered ? "resume-recovered" : "resumed", turnCount: turns.length,
        totalMs: Date.now() - startedAt
      });
      return payload.threadId;
    } catch (error) {
      appendRuntimeLog("codex-thread-continuity", {
        outcome: "failed", stage, recovered, totalMs: Date.now() - startedAt,
        code: typeof error?.code === "string" ? error.code : "DOMI_CODEX_THREAD_RESUME_FAILED"
      });
      const failure = new Error(`无法恢复原 Codex 对话：${error instanceof Error ? error.message : String(error)} 原对话已保留，未创建空白对话；请稍后重试，或明确新建任务。`);
      failure.code = error?.code || "DOMI_CODEX_THREAD_RESUME_FAILED";
      throw failure;
    }
  }

  const started = await client.request("thread/start", {
    model,
    serviceTier,
    cwd: workspacePath,
    runtimeWorkspaceRoots: [workspacePath],
    approvalPolicy: "never",
    sandbox,
    serviceName: "domi",
    ...threadPersistenceOptions(payload),
    config: {
      web_search: payload.webSearch === false ? "disabled" : "live",
      ...(effort ? { model_reasoning_effort: effort } : {})
    }
  });
  if (!started?.thread?.id) throw new Error("Codex 未返回新对话标识。");
  codexThreadTurnIds.set(started.thread.id, new Set());
  rememberCodexThreadSandbox(started.thread.id, started, workspacePath);
  if (payload.ephemeral !== true) {
    liveCodexThreads.set(
      started.thread.id,
      codexThreadRuntimeKey(workspacePath, sandbox)
    );
  }
  return started.thread.id;
}

async function saveRuntimeSettings(request) {
  if (updateRestartPreparing) {
    return {
      ok: false,
      error: "domi 正在安全重启以完成更新，暂不修改运行设置。"
    };
  }
  const current = getAppSettings().load().settings;
  const {
    storageMigration = "none",
    ...settingsRequest
  } = request || {};
  // Local SQLite + Markdown is the only backend available to new users. Keep
  // an existing Feishu-primary installation in its original mode until its
  // records have been explicitly imported; never make them appear missing by
  // silently switching that user to an empty local database.
  settingsRequest.storageBackend = current.storageBackend === "feishu"
    ? "feishu"
    : "local";
  const codexConnectionChanged = [
    "codexPath",
    "authMode",
    "apiBaseUrl",
    "apiModel",
    "relayCredentialConfigured"
  ].some((key) => Object.prototype.hasOwnProperty.call(settingsRequest, key)
    && settingsRequest[key] !== current[key]);
  const codexPathChanged = Object.prototype.hasOwnProperty.call(settingsRequest, "codexPath")
    && settingsRequest.codexPath !== current.codexPath;
  const dataConnectionChanged = [
    "storageBackend",
    "projectBaseToken",
    "projectTableId",
    "peopleBaseToken",
    "peopleTableId",
    "radarBaseToken",
    "radarTableId",
    "wikiSpaceId",
    "taskDocumentUrl",
    "localLibraryDir",
    "localRepositoryDir"
  ].some((key) => Object.prototype.hasOwnProperty.call(settingsRequest, key)
    && settingsRequest[key] !== current[key]);
  const completingOnboarding = settingsRequest.onboardingComplete === true && !current.onboardingComplete;
  const connectionChanged = codexConnectionChanged || dataConnectionChanged || completingOnboarding;
  if (connectionChanged) {
    const maintenance = prepareCodexConnectionMaintenance(
      "请先停止正在执行的用户任务，再修改 Codex 或资料库连接。"
    );
    if (!maintenance.ok) return maintenance;
  }
  try {
    if (settingsRequest.authMode === "chatgpt" && current.authMode === "relay") {
      const restored = getCodexBootstrap().restoreChatGPTConfig();
      if (!restored.ok) {
        return { ok: false, error: restored.error || "无法恢复 ChatGPT Codex 配置。" };
      }
    }
    const result = getAppSettings().save(settingsRequest);
    if (dataConnectionChanged || completingOnboarding) {
      serviceCoordinator.invalidate("domi:sync");
      serviceCoordinator.invalidate("domi:lark-status");
    }
    if (["storageBackend", "localLibraryDir", "localRepositoryDir"].some(
      (key) => Object.prototype.hasOwnProperty.call(settingsRequest, key)
        && settingsRequest[key] !== current[key]
    )) {
      allowedMarkdownAssetPaths.clear();
    }
    getUpdateService().configureChannel(result.settings.updateChannel);
    const warning = current.storageBackend === "feishu"
      ? "旧版飞书主库仍按原模式运行；在安全导入本地完成前不会静默切换，现有读写和文档连接都会保留。"
      : storageMigration === "local-to-feishu"
        ? "已保留飞书连接；domi 不再迁移或切换主资料库，本地 SQLite + Markdown 继续作为唯一数据源。"
        : "";
    if (!codexConnectionChanged) return { ok: true, ...result, warning };
    if (codexPathChanged) {
      // Revalidate the chosen executable before reporting the saved connection.
      runtimeSourcesKey = "";
    }
    resetCodexClient();
    const codex = await runCodexCheck();
    if (codex.path) {
      const appliedSettings = getAppSettings().load().settings;
      if (appliedSettings.codexPath !== codex.path) {
        // resolveCodexBinary returns a realpath. Persist the exact executable
        // that was checked so a package-manager symlink cannot leave setup in
        // a permanent draft-path/runtime-path mismatch.
        getAppSettings().save({ codexPath: codex.path });
      }
    }
    // Runtime preparation canonicalizes symlinked/package-manager Codex paths.
    // Return the post-check settings rather than the pre-check save snapshot so
    // onboarding can immediately test the exact binary it just applied.
    return { ok: true, ...getAppSettings().load(), codex, warning };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function installCodexCli() {
  const maintenance = prepareCodexConnectionMaintenance(
    "请先停止正在执行的用户任务，再安装 Codex CLI。"
  );
  if (!maintenance.ok) return maintenance;
  const result = await getCodexBootstrap().install();
  if (!result.ok) return result;
  getAppSettings().save({ codexPath: result.path });
  resetCodexClient();
  return { ...result, pausedBackgroundRuns: maintenance.pausedBackgroundRuns };
}

async function codexRuntimeStatus() {
  const status = await getCodexBootstrap().runtimeStatus();
  return activeCodexRuntime?.source === "desktop"
    ? { ...status, path: activeCodexRuntime.path, version: activeCodexRuntime.version, managed: false } : status;
}

async function updateCodexRuntime() {
  const maintenance = prepareCodexConnectionMaintenance(
    "请先停止正在执行的用户任务，再更新 Codex Runtime。"
  );
  if (!maintenance.ok) return maintenance;
  const result = await getCodexBootstrap().updateRuntime();
  if (!result.ok) return result;
  getAppSettings().save({ codexPath: result.path });
  resetCodexClient();
  return { ...result, pausedBackgroundRuns: maintenance.pausedBackgroundRuns };
}

async function rollbackCodexRuntime() {
  const maintenance = prepareCodexConnectionMaintenance(
    "请先停止正在执行的用户任务，再恢复 Codex Runtime。"
  );
  if (!maintenance.ok) return maintenance;
  const result = await getCodexBootstrap().rollbackRuntime();
  if (!result.ok) return result;
  getAppSettings().save({ codexPath: result.path });
  resetCodexClient();
  return { ...result, pausedBackgroundRuns: maintenance.pausedBackgroundRuns };
}

async function configureCodexRelay(request = {}) {
  return codexConnectionTests.run(request, async ({ signal, deadlineAt, remainingMs, setStage }) => {
    throwIfCodexCheckAborted(signal);
    const maintenance = prepareCodexConnectionMaintenance(
      "请先停止正在执行的用户任务，再修改 Codex 中转站。"
    );
    if (!maintenance.ok) return maintenance;

    setStage("relay-config");
    const result = await getCodexBootstrap().configureRelay(request, {
      signal,
      timeoutMs: remainingMs()
    });
    if (!result.ok) return result;

    // Keep app settings and the already-written Codex provider configuration
    // consistent even if cancellation lands immediately after the atomic file
    // write. Validation below is still abortable and does not mark it verified.
    getAppSettings().save({
      authMode: "relay",
      apiBaseUrl: result.baseUrl,
      apiModel: result.model,
      relayCredentialConfigured: true,
      codexPath: result.codexPath
    });
    throwIfCodexCheckAborted(signal);

    setStage("relay-runtime-auth");
    resetCodexClient();
    const codex = await runCodexCheck({ signal, deadlineAt });
    throwIfCodexCheckAborted(signal);
    if (!codex.ok) {
      return {
        ok: false,
        configured: true,
        codex,
        error: codex.error || "中转站已配置，但 Codex App Server 尚未就绪。"
      };
    }

    setStage("relay-model-tool");
    const verification = await verifyCurrentCodexWorkflow(codex, { signal, timeoutMs: remainingMs(), setStage });
    throwIfCodexCheckAborted(signal);
    return {
      ok: verification.ok,
      configured: true,
      codex,
      verification,
      diagnosticCode: verification.diagnosticCode,
      pausedBackgroundRuns: maintenance.pausedBackgroundRuns,
      error: verification.ok ? "" : verification.error || "中转站测试失败。"
    };
  });
}

async function verifyCurrentCodexWorkflow(codex, options) {
  const settings = getAppSettings().load().settings;
  try {
    return await verifyCodexWorkflow({
      ...options, version: app.getVersion(), runtime: await getPreparedCodexRuntime(),
      models: codex.models,
      workspacePath: settings.localRepositoryDir || settings.localLibraryDir || demoWorkspace
    });
  } catch (error) {
    if (["EACCES", "EPERM", "ENOTDIR", "EROFS", "ENOSPC"].includes(error?.code)) {
      const failure = new Error(error.code === "ENOSPC" ? "磁盘空间不足，请释放空间后重试。" : "无法保存资料，请允许 domi 访问该文件夹，或更换保存位置。");
      failure.code = "DOMI_WORKSPACE_NOT_WRITABLE";
      throw failure;
    }
    throw error;
  }
}

async function testCodexConnection(request = {}) {
  return codexConnectionTests.run(request, async ({ signal, deadlineAt, remainingMs, setStage }) => {
    throwIfCodexCheckAborted(signal);
    const maintenance = prepareCodexConnectionMaintenance(
      "请先停止正在执行的用户任务，再运行 Codex 连接测试。"
    );
    if (!maintenance.ok) return maintenance;

    setStage("runtime-auth");
    throwIfCodexCheckAborted(signal);
    resetCodexClient();
    const codex = await runCodexCheck({ signal, deadlineAt });
    throwIfCodexCheckAborted(signal);
    if (!codex.ok) {
      return { ok: false, codex, error: codex.error || "Codex App Server 不可用。" };
    }

    setStage("model-tool");
    const verification = await verifyCurrentCodexWorkflow(codex, { signal, timeoutMs: remainingMs(), setStage });
    throwIfCodexCheckAborted(signal);
    return {
      ok: verification.ok,
      codex,
      verification,
      diagnosticCode: verification.diagnosticCode,
      pausedBackgroundRuns: maintenance.pausedBackgroundRuns,
      error: verification.ok ? "" : verification.error || "Codex 连接测试失败。"
    };
  });
}

function cancelCodexConnectionTest(request = {}) {
  return codexConnectionTests.cancel(request?.requestId);
}

async function startChatGptLogin() {
  try {
    await ensureCodexRuntimeReady();
    const restored = getCodexBootstrap().restoreChatGPTConfig();
    if (!restored.ok) {
      return { ok: false, error: restored.error || "无法恢复 ChatGPT Codex 配置。" };
    }
    getAppSettings().save({
      authMode: "chatgpt",
      apiBaseUrl: "",
      apiModel: "",
      relayCredentialConfigured: false
    });
    if (restored.changed) resetCodexClient();
    const response = await getCodexClient().request("account/login/start", {
      type: "chatgpt",
      appBrand: "codex",
      codexStreamlinedLogin: true,
      useHostedLoginSuccessPage: true
    });
    if (!response?.authUrl) {
      return { ok: false, error: "Codex 没有返回登录地址。" };
    }
    await shell.openExternal(response.authUrl);
    return { ok: true, loginId: response.loginId, authUrlOpened: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function runSystemDiagnostics() {
  const checks = [];
  const startedAt = Date.now();
  const push = (id, label, ok, detail) => checks.push({ id, label, ok, detail });

  const settings = getAppSettings().load();
  push(
    "secure-storage",
    "macOS Keychain",
    settings.secureStorageAvailable,
    settings.secureStorageAvailable ? "加密存储可用" : "系统加密存储不可用"
  );

  try {
    ensureDemoWorkspace();
    verifyWorkspace(settings.settings.localRepositoryDir || demoWorkspace);
    push("workspace", "资料保存", true, "文件写入和回读正常");
  } catch (error) {
    push("workspace", "本地工作区", false, error instanceof Error ? error.message : String(error));
  }

  try {
    getStateStore().loadAppSettings("runtime", {});
    push("database", "本地数据库", true, "SQLite 读写层正常");
  } catch (error) {
    push("database", "本地数据库", false, error instanceof Error ? error.message : String(error));
  }

  const codex = await runCodexCheck();
  push(
    "codex",
    "Codex App Server",
    codex.connectionOk,
    codex.connectionOk
      ? `${codex.version} · ${codex.providerLabel}`
      : codex.error || "Codex 不可用"
  );
  if (codexNetworkDiagnostic) push("network", "网络连接方式", codexNetworkDiagnostic.ok !== false,
    [codexNetworkDiagnostic.message || codexNetworkDiagnostic.status || codexNetworkDiagnostic.source || "已检查",
      codexNetworkDiagnostic.code].filter(Boolean).join(" · "));
  const capabilities = workflowCapabilities(codex.models);
  for (const check of capabilities.checks) push(`model-${check.id}`, check.label, check.ok,
    check.ok ? `${check.model} · ${check.effort}` : `当前连接缺少支持 ${check.effort} 推理的适用模型`);
  push(
    "domi-plugin-package",
    "内置 domi 插件",
    Boolean(codex.pluginSetup?.ok),
    codex.pluginSetup?.ok
      ? `v${codex.pluginSetup.version || codex.pluginSetup.bundledVersion || "未知"}${codex.pluginSetup.gitCommit ? ` · ${codex.pluginSetup.gitCommit.slice(0, 8)}` : ""}`
      : codex.pluginSetup?.error || "尚未完成内置插件安装"
  );

  try {
    const health = await getDomiIntegration().status();
    const pluginOk = Boolean(health.plugin?.ok);
    push(
      "domi",
      "domi 插件",
      pluginOk,
      pluginOk ? `v${health.plugin.version}` : health.plugin?.error || "未检测到插件"
    );
    push(
      "plaud",
      "PLAUD 录音转写",
      Boolean(health.plaud?.ok || health.plaud?.disabled),
      health.plaud?.disabled
        ? "未启用（已跳过连接检测）"
        : health.plaud?.ok
          ? `已连接 · ${health.plaud.queueCount || 0} 条本机队列记录`
          : health.plaud?.error || "未检测到 domi 专用浏览器中的 PLAUD 登录"
    );
  } catch (error) {
    push("domi", "domi 插件", false, error instanceof Error ? error.message : String(error));
    push("plaud", "PLAUD 录音转写", false, "domi 插件未就绪，暂时无法检测 PLAUD");
  }

  return sanitizeDiagnosticReport({
    ok: checks.every((check) => check.ok),
    generatedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    app: { name: appName, version: app.getVersion(), packaged: app.isPackaged },
    system: { platform: process.platform, arch: process.arch, release: os.release() },
    connection: {
      ok: codex.connectionOk,
      stage: codex.stage,
      diagnosticCode: codex.diagnosticCode,
      authMode: settings.settings.authMode,
      providerLabel: codex.providerLabel,
      apiBaseUrl: codex.apiBaseUrl || "",
      credentialStored: codex.credentialStored
    },
    network: codexNetworkDiagnostic,
    checks
  });
}

async function exportSystemDiagnostics(sender, report) {
  try {
    const owner = BrowserWindow.fromWebContents(sender);
    const result = await dialog.showSaveDialog(owner, {
      title: "导出 domi 诊断报告",
      defaultPath: `domi-诊断-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }]
    });
    if (result.canceled || !result.filePath) return { ok: true, canceled: true };
    const safeReport = sanitizeDiagnosticReport(report?.checks ? report : await runSystemDiagnostics());
    await fs.promises.writeFile(result.filePath, JSON.stringify(safeReport, null, 2), "utf8");
    return { ok: true, canceled: false, path: result.filePath };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function explicitFeishuWriteIntent(payload) {
  return classifyFeishuWriteIntentFromRun(payload);
}

function needsLarkAccess(payload) {
  const backend = getAppSettings().load().settings.storageBackend;
  const requestText = String(payload?.requestText || "");
  // The local intake template mentions optional Feishu references on every run.
  // Explicit links still benefit from preflight; the plugin can look up other references on demand.
  if (backend === "local" && payload?.requestOrigin === "programmatic"
    && payload?.workflowId === "domi-router" && payload?.plaudAccess?.kind === "recording") {
    return /https?:\/\/(?:[\w-]+\.)*(?:feishu\.cn|larksuite\.com)(?:[/:?#]|$)/i.test(requestText);
  }
  if (feishuReferenceRequestPattern.test(requestText)) return true;
  if (backend === "local") return false;
  if (payload?.workflowId === "schedule") return larkRequestPattern.test(requestText);
  if (payload?.workflowId === "domi-analyst") {
    return larkRequestPattern.test(requestText);
  }
  return externalDomiWorkflows.has(payload?.workflowId)
    || larkRequestPattern.test(requestText);
}

function domiOutputRuntimeContext() {
  return [
    "domi 客户端输出能力：默认使用普通 Markdown；支持文件引用 :codex-file-citation。",
    '聊天中的可选后续建议可使用独立单行列表项：- :codex-followup[简短操作名]{prompt="完整后续请求"}。按钮只将请求填入草稿，用户发送后才执行，不代表任务已经开始或完成。',
    "正式纪要、研究报告及其他保存或导出的文档不写入 UI 指令；确有信息的后续事项使用普通文字。",
    "除用户明确要求解释语法、展示代码示例或指定原文外，不展示其他未支持的 Codex 协议；遵循用户明确的内容与格式要求。"
  ].join("\n");
}

function repositoryRuntimeContext(payload) {
  if (!externalDomiWorkflows.has(payload?.workflowId)
    && !larkRequestPattern.test(String(payload?.requestText || ""))) {
    return "";
  }
  const settings = getAppSettings().load().settings;
  const feishuWriteIntent = explicitFeishuWriteIntent(payload);
  if (payload?.workflowId === "schedule") {
    return [
      "domi 本轮日历配置事实：",
      `- 默认解释时区：${settings.outlookCalendarTimezone || "Asia/Shanghai"}。`,
      "- 实际发送账号必须通过 Outlook Calendar get_profile 实时取得；本机记录只用于设置界面展示，不能切换或替代连接器身份。",
      `- 本机保存了 ${parseCalendarRecipients(settings.outlookCalendarRecipients).length} 个常用参会人候选；只有客户端已加入本轮输入的邮箱才算选中。`,
      "- 一个或多个参会人邮箱必须来自本轮用户输入；未提供时主动询问，不得自动群发常用参会人列表。",
      "- 不得把私人邮箱写入产物或日志。"
    ].join("\n");
  }
  if (settings.storageBackend === "local") {
    return [
      "domi 本轮资料库事实：",
      "- 后端：local。",
      `- SQLite：${settings.localDatabasePath}`,
      `- Markdown 与资料目录：${settings.localRepositoryDir}。`,
      "- 使用 domi:investment-mgmt 本地后端；不得把权威资料库静默切换到飞书。",
      "- 已连接的飞书 Wiki、云文档、Base 和云盘只可按任务需要做只读检索与引用；只读失败不得阻塞本地交付，也不得据此改变本地主库。",
      feishuWriteIntent
        ? "- 用户本轮原始消息明确要求飞书写入；只对该消息唯一指定的动作和目标执行，不扩大范围，也不改变本地后端。"
        : "- 本轮没有用户原始飞书写入指令：禁止创建、编辑、更新、覆盖、上传或发布任何飞书文档、Wiki 节点、Base 记录或消息。"
    ].join("\n");
  }
  const legacyManagementWrite = legacyFeishuPrimaryWriteWorkflows.has(
    String(payload?.workflowId || "")
  );
  return [
    "domi 本轮资料库事实：",
    "- 后端：legacy_feishu_primary；仅在完成安全本地导入前兼容既有主库。",
    "- 使用本机已经固定映射的既有 Base、唯一 Wiki 项目文档与本地材料目录；错误时不要静默切换后端，也不得创建第二套管理库。",
    legacyManagementWrite
      ? "- 当前工作流可严格按对应 domi Skill 完成既有 Base／唯一 Wiki 主文档的管理闭环；权限只覆盖本机既有固定目标、必要字段和写后回读。"
      : "- 当前工作流没有旧主库管理写入权限；既有 Base／Wiki 只读。",
    "- 普通飞书云文档、任意 Wiki 节点、外部发布副本和消息不属于旧主库管理闭环。",
    feishuWriteIntent
      ? "- 用户本轮原始消息明确要求额外的飞书外部写入；只对该消息唯一指定的动作和目标执行。"
      : "- 本轮没有用户原始飞书外部写入指令：除上述既有主库管理闭环外，不得创建、编辑、更新、覆盖或发布任何飞书外部内容。"
  ].join("\n");
}

async function larkRuntimeContext(required) {
  if (!required) return "";
  const status = await serviceCoordinator.run(
    "domi:lark-status",
    () => getDomiIntegration().larkStatus(),
    {
      ttlMs: LARK_STATUS_CACHE_TTL_MS,
      retries: 0,
      allowStale: true
    }
  );
  const identity = status.userName ? `，当前用户：${status.userName}` : "";
  if (status.ok) {
    return [
      "domi 本轮飞书连接事实：",
      `- lark-cli 已验证可用${identity}；路径：${status.cliPath}。`,
      "- 飞书任务应实际调用 lark-cli；失败时报告真实错误，不推测授权状态。"
    ].join("\n");
  }
  return [
    "domi 本轮飞书连接事实：",
    `- lark-cli 预检失败；路径：${status.cliPath}。`,
    `- 实际错误：${status.error || "未返回错误详情"}。`,
    "- 请基于该错误处理，不推测其他授权原因。",
    "- 不要要求用户填写 Base Token、Table ID、Wiki Space ID，也不要要求用户把本地资料库切换成飞书。",
    "- 如果本轮只是创建飞书文档或发送飞书消息，请引导用户前往“设置 → 资料连接 → 连接飞书”；连接完成后继续原请求。"
  ].join("\n");
}

async function feishuDocumentWriteContext(payload) {
  const intent = classifyFeishuDocumentIntentFromRun(payload);
  if (!intent) return "";
  const candidates = feishuMarkdownSourceCandidates(payload);
  if (intent.action !== "publish-copy" || candidates.length !== 1) {
    return safeFeishuExportContext({ intent, candidates });
  }
  let result;
  try {
    result = await getDomiIntegration().publishLocalMarkdownToFeishu({
      sourcePath: candidates[0],
      title: path.basename(candidates[0], path.extname(candidates[0]))
    });
  } catch (error) {
    result = {
      ok: false,
      remoteWrite: false,
      stage: "host",
      error: error instanceof Error ? error.message : String(error)
    };
  }
  return safeFeishuExportContext({ intent, candidates, result });
}

async function confirmExternalDomiRun(sender, payload) {
  // The setup guidance assistant receives only a fixed phase and a locally
  // classified error. Keep it read-only and offline even when the user has
  // globally enabled external access; it must never inspect credentials or
  // perform login, authorization, administrator or resource-write actions.
  if (payload?.workflowId === "connection-guidance") {
    return { allowed: true, sandbox: "read-only" };
  }
  const accessMode = getAppSettings().load().settings.externalAccessMode;
  if (accessMode === "always") {
    return { allowed: true, sandbox: "danger-full-access" };
  }
  const workflowDetail = externalDomiWorkflows.get(payload?.workflowId);
  const larkLookup = larkRequestPattern.test(String(payload?.requestText || ""));
  const detail = workflowDetail || (larkLookup
    ? "读取飞书 Wiki、Watching List、People 人脉库或本地资料库材料"
    : "");
  if (!detail) return { allowed: true, sandbox: "workspace-write" };
  const owner = BrowserWindow.fromWebContents(sender);
  const options = {
    type: "warning",
    title: "允许 domi 本次访问外部数据？",
    message: "本次任务需要临时扩展 Codex 权限",
    detail: `${detail}。\n\n权限只应用于本次任务；其他普通对话仍在项目工作区沙箱中运行。`,
    buttons: ["取消", "允许本次运行"],
    defaultId: 1,
    cancelId: 0,
    noLink: true
  };
  const result = owner
    ? await dialog.showMessageBox(owner, options)
    : await dialog.showMessageBox(options);
  return {
    allowed: result.response === 1,
    sandbox: result.response === 1 ? "danger-full-access" : "workspace-write"
  };
}

function assertCodexRunNotCancelled(runId) {
  if (!cancelledCodexRunIds.has(runId)) return;
  const error = new Error("任务已在准备阶段停止，未提交给 Codex。");
  error.code = "DOMI_CODEX_RUN_CANCELLED";
  throw error;
}

function markRunMaterialIndexInjected(run) {
  if (run.materialIndexMarked || !run.researchCache?.materialContext) return;
  try {
    markProjectMaterialIndexInjected(run.researchCache, run.threadId);
    run.materialIndexMarked = true;
  } catch {
    // Index bookkeeping is optional. A later turn may repeat the index, but a
    // cache write failure must never interrupt or invalidate the user's task.
  }
}

async function reconcileCodexTurnStart(run) {
  if (run.finished || activeRuns.get(run.runId) !== run) return;
  if (run.reconciliation) return run.reconciliation;
  clearTimeout(run.reconcileTimer);
  const pending = (async () => {
    try {
      const response = await getCodexClient().request("thread/read", {
        threadId: run.threadId, includeTurns: true
      }, { timeoutMs: 5_000 });
      if (run.finished || activeRuns.get(run.runId) !== run) return;
      const turns = Array.isArray(response?.thread?.turns) ? response.thread.turns : [];
      const candidates = run.turnId
        ? turns.filter((turn) => turn.id === run.turnId)
        : turns.filter((turn) => turn.id && !run.retiredTurnIds.has(turn.id));
      // No new turn, multiple new turns, or an unreadable snapshot is still an
      // unknown submission outcome. Never resend the prompt or release its
      // thread to the queue based on absence from one diagnostic read.
      if (candidates.length !== 1) return;
      const turn = candidates[0];
      if (!bindCodexRunToTurn(run, turn.id)) return;
      const status = classifyCodexTurnStatus(turn.status);
      const running = /^(inprogress|in_progress|running)$/i.test(String(turn.status || ""));
      if (!running && !["completed", "failed", "stopped"].includes(status)) return;
      const knownTurns = codexThreadTurnIds.get(run.threadId) || new Set();
      knownTurns.add(turn.id);
      codexThreadTurnIds.set(run.threadId, knownTurns);
      run.startOutcomeUnknown = false;
      markRunMaterialIndexInjected(run);
      run.turnAcceptedAt ||= Date.now();
      const messages = (Array.isArray(turn.items) ? turn.items : [])
        .filter((item) => item.type === "agentMessage");
      const message = messages.findLast((item) => item.phase === "final_answer") || messages.at(-1);
      if (message?.text) run.output = message.text;
      if (!running) {
        handleCodexNotification("turn/completed", { threadId: run.threadId, turnId: turn.id, turn });
      } else {
        publishCodexEvent(run.sender, run.runId, { type: "reconnected", threadId: run.threadId,
          turnId: turn.id, summary: "已确认原任务正在执行，继续接收结果" });
        armRunIdleTimeout(run);
        if (run.stopRequested) void stopCodex(run.runId);
      }
    } catch (error) {
      appendRuntimeLog("codex-turn-start-reconcile-pending", {
        runId: run.runId, error: boundedRuntimeText(error?.message || error, 1_000)
      });
    }
  })();
  run.reconciliation = pending;
  try {
    await pending;
  } finally {
    if (run.reconciliation === pending) run.reconciliation = null;
    if (!run.finished && activeRuns.get(run.runId) === run && run.startOutcomeUnknown) {
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(run.reconcileAttempts || 0, 5));
      run.reconcileAttempts = (run.reconcileAttempts || 0) + 1;
      run.reconcileTimer = setTimeout(() => void reconcileCodexTurnStart(run), delay);
      run.reconcileTimer.unref();
    }
  }
}

async function runCodex(sender, payload) {
  if (updateRestartPreparing) {
    return {
      ok: false,
      runId: payload?.runId || "",
      error: "domi 正在安全重启以完成更新，重启后会恢复当前对话。"
    };
  }
  const runId = payload?.runId || `run-${Date.now()}`;
  const acceptedAt = Date.now();
  const prompt = String(payload?.prompt || "").trim();
  const requestedThreadId = payload?.ephemeral === true ? "" : String(payload?.threadId || "");
  ensureDemoWorkspace();
  const settings = getAppSettings().load().settings;
  const localEntityRequest = settings.storageBackend === "local"
    && ["project", "person"].includes(payload?.externalType)
    && String(payload?.externalRecordId || "").trim()
    ? {
        entityType: payload.externalType,
        recordId: String(payload.externalRecordId).trim()
      }
    : null;
  let workspacePath = demoWorkspace;
  if (!prompt) {
    return {
      ok: false,
      runId,
      output: "",
      error: "任务内容不能为空。",
      workspacePath
    };
  }

  if (activeRuns.has(runId) || startingCodexRunIds.has(runId)) {
    return {
      ok: false,
      runId,
      output: "",
      error: "该任务已经在执行。",
      workspacePath
    };
  }
  if (requestedThreadId && (startingCodexThreadIds.has(requestedThreadId)
    || [...activeRuns.values()].some((run) => run.threadId === requestedThreadId))) {
    return { ok: false, runId, output: "", workspacePath,
      error: "原对话仍有任务运行或正在确认执行状态，请先恢复或停止它，避免重复提交。" };
  }

  if (String(payload?.workflowId || "").startsWith("user-skill:") && skillHubCodexReloadPending) {
    if (!codexClientIdleForSkillReload(activeRuns, startingCodexRunIds)) {
      return {
        ok: false,
        runId,
        output: "",
        error: "用户 Skill 更新正在等待当前任务结束后生效；不会中断已有任务，请稍后重试。",
        workspacePath
      };
    }
    skillHubCodexReloadPending = false;
    resetCodexClient();
  }

  startingCodexRunIds.add(runId);
  todoRunWatchdog.arm(runId, payload);
  if (requestedThreadId) startingCodexThreadIds.add(requestedThreadId);
  let plaudWorkflowReserved = false;
  try {
    const entityWorkspaceResolution = localEntityRequest
      ? await resolveCanonicalEntityWorkspace(localEntityRequest, { repairMissing: true })
      : null;
    assertCodexRunNotCancelled(runId);
    const canonicalEntityWorkspace = entityWorkspaceResolution?.ok
      ? entityWorkspaceResolution.workspacePath : null;
    if (localEntityRequest && !canonicalEntityWorkspace) {
      return { ok: false, runId, output: "", error: entityWorkspaceResolution?.error
        || "当前项目或人物记录没有唯一且可访问的本地目录，请先处理目录冲突后重试。" };
    }
    const requestedWorkspace = validCodexWorkspace(payload?.workspacePath);
    const genericWorkspace = requestedWorkspace && !isEntityWorkspace(requestedWorkspace)
      ? requestedWorkspace : null;
    workspacePath = localEntityRequest ? canonicalEntityWorkspace : genericWorkspace || demoWorkspace;
    await ensureCodexRuntimeReady(runId);
    assertCodexRunNotCancelled(runId);
    const larkRequired = needsLarkAccess(payload);
    const execution = await confirmExternalDomiRun(sender, payload);
    assertCodexRunNotCancelled(runId);
    if (!execution.allowed) {
      return {
        ok: false,
        runId,
        output: "",
        error: "已取消 domi 外部数据访问，本次工作流未运行。",
        workspacePath
      };
    }
    // Wait before taking a PLAUD reservation: activation itself drains that
    // queue. Holding the reservation while awaiting activation would deadlock.
    // startingCodexRunIds already prevents a new activation from overtaking us.
    await getDomiPluginActivationGate().waitForActivation();
    assertCodexRunNotCancelled(runId);
    const plaudWorkflowPlan = getDomiIntegration().plaudWorkflowPlan(payload);
    if (plaudWorkflowPlan.requiresBrowser) {
      // Reserve before draining the reader. A second recording task joins the
      // FIFO reservation instead of stopping another task's browser session.
      plaudWorkflowReserved = true;
      await getDomiIntegration().reservePlaudForWorkflow(runId);
      assertCodexRunNotCancelled(runId);
    }
    const client = getCodexClient();
    assertCodexRunNotCancelled(runId);
    const researchCacheScope = projectResearchCacheScope(payload, workspacePath);
    const researchCachePromise = prepareProjectResearchCache({
      stateStore: getStateStore(),
      includeMaterialIndex: payload?.privateOutput !== true,
      payload: {
        ...payload,
        ...(researchCacheScope.allowed ? {} : { externalType: undefined }),
        cacheNamespace: researchCacheNamespace()
      },
      workspacePath: researchCacheScope.workspacePath
    }).catch(() => ({
      context: "",
      cacheHit: false,
      identity: null,
      inventory: null,
      previous: null
    }));
    const repositoryContextPromise = Promise.resolve(repositoryRuntimeContext(payload));
    const larkContextPromise = larkRuntimeContext(larkRequired);
    const feishuWriteContextPromise = feishuDocumentWriteContext(payload);
    const threadPromise = client.start().then(() => {
      assertCodexRunNotCancelled(runId);
      return resolveThread(client, payload, workspacePath, execution.sandbox);
    });
    const [threadId, repositoryContext, larkContext, feishuWriteContext, preparedResearchCache] = await Promise.all([
      threadPromise,
      repositoryContextPromise,
      larkContextPromise,
      feishuWriteContextPromise,
      researchCachePromise
    ]);
    assertCodexRunNotCancelled(runId);
    const actualCacheContext = preparedProjectResearchCacheContext(
      preparedResearchCache,
      threadId
    );
    const researchCache = { ...preparedResearchCache, ...actualCacheContext };
    const runtimeContext = [domiOutputRuntimeContext(), plaudWorkflowPlan.runtimeContext, repositoryContext, larkContext, feishuWriteContext, researchCache.materialContext, researchCache.context]
      .filter(Boolean)
      .join("\n\n");
    const threadReadyAt = Date.now();

    const model = payload.model && payload.model !== "default" ? payload.model : undefined;
    const effort = payload.reasoningEffort && payload.reasoningEffort !== "default"
      ? payload.reasoningEffort
      : undefined;
    const serviceTier = payload.serviceTier === "standard"
      ? null
      : payload.serviceTier && payload.serviceTier !== "default"
        ? payload.serviceTier
        : undefined;
    const sandboxPolicy = codexTurnSandboxPolicy(execution.sandbox, workspacePath, threadId,
      payload?.workflowId === "connection-guidance");
    const completion = new Promise((resolve) => {
      const run = {
        runId,
        sender,
        threadId,
        turnId: null,
        retiredTurnIds: new Set(codexThreadTurnIds.get(threadId) || []),
        executionMode: codexRunExecutionMode(payload),
        output: "",
        eventCount: 0,
        tokenUsageTracker: createRunUsageTracker(),
        workspacePath,
        privateOutput: payload?.privateOutput === true,
        externalType: payload?.externalType || "",
        externalRecordId: payload?.externalRecordId || "",
        workflowId: payload?.workflowId || "",
        todoSyncWatchdogProtected: isTodoSyncRun(runId, payload),
        plaudWorkflowReserved,
        useDomiPlugin: payload?.useDomiPlugin === true,
        slidesDeliveryPolicy: normalizedSlidesDeliveryPolicy(payload?.slidesDeliveryPolicy),
        slidesDeliveryCorrectionAttempts: 0,
        deliveryCorrectionStarting: false,
        deliveryGatePending: false,
        turnParameters: { model, effort, serviceTier,
          sandboxPolicy,
          runtimeWorkspaceRoots: [workspacePath] },
        allowUserInput: payload?.allowUserInput !== false,
        workspaceIdentity: directoryIdentity(workspacePath),
        finished: false,
        acceptedAt,
        threadReadyAt,
        turnAcceptedAt: null,
        researchCache,
        pendingUserInputs: new Map(),
        stopRequested: false,
        resolve
      };
      activeRuns.set(runId, run);
      armRunIdleTimeout(run);
    });

    publishCodexEvent(sender, runId, {
      type: "thread",
      threadId,
      summary: requestedThreadId === threadId ? "已恢复 Codex 对话" : "已创建 Codex 对话"
    });

    try {
      const response = await requestCodexTurn(client, {
        threadId,
        model,
        effort,
        serviceTier,
        cwd: workspacePath,
        runtimeWorkspaceRoots: [workspacePath],
        sandboxPolicy,
        approvalPolicy: "never"
      }, prompt, runtimeContext, {
        onCompatibility: ({ message, error }) => {
          if (process.env.NODE_ENV !== "production" && error) {
            process.stderr.write(
              `[codex compatibility] ${error instanceof Error ? error.message : String(error)}\n`
            );
          }
          publishCodexEvent(sender, runId, {
            type: "compatibility",
            threadId,
            summary: message
          });
        }
      });
      const run = activeRuns.get(runId);
      if (run && bindCodexRunToTurn(run, response.turn.id)) {
        run.turnAcceptedAt = Date.now();
        markRunMaterialIndexInjected(run);
        const knownTurns = codexThreadTurnIds.get(threadId) || new Set();
        knownTurns.add(run.turnId);
        codexThreadTurnIds.set(threadId, knownTurns);
        if (run.stopRequested) void stopCodex(runId);
      }
    } catch (error) {
      const run = activeRuns.get(runId);
      if (run) {
        if (error?.responseReceived === true || error?.requestSent === false) {
          finishRun(run, "failed", { error: error instanceof Error ? error.message : String(error) });
        } else {
          run.startOutcomeUnknown = true;
          clearTimeout(run.idleTimer);
          publishCodexEvent(sender, runId, { type: "reconnecting", threadId, turnId: run.turnId,
            summary: "正在确认原任务是否已开始；确认前保留任务，不重复提交" });
          await reconcileCodexTurnStart(run);
        }
      }
    }

    return completion;
  } catch (error) {
    if (error?.code === "DOMI_CODEX_RUN_CANCELLED") {
      return { ok: true, stopped: true, runId, output: "", error: "", workspacePath };
    }
    return {
      ok: false,
      runId,
      output: "",
      error: error instanceof Error ? error.message : String(error),
      workspacePath
    };
  } finally {
    // Returning `completion` enters this finally before the model task ends.
    // Active/uncertain starts release in finishRun; failed preflights release here.
    if (plaudWorkflowReserved && !activeRuns.has(runId)) {
      getDomiIntegration().releasePlaudWorkflow(runId);
    }
    startingCodexRunIds.delete(runId);
    schedulePendingSkillHubCodexReload();
    scheduleIdleCodexRelease();
    if (!activeRuns.has(runId)) todoRunWatchdog.clear(runId);
    cancelledCodexRunIds.delete(runId);
    if (requestedThreadId) startingCodexThreadIds.delete(requestedThreadId);
  }
}

async function stopCodex(runId) {
  let run = activeRuns.get(runId);
  if (!run) {
    if (startingCodexRunIds.has(runId)) {
      cancelledCodexRunIds.add(runId);
      getDomiIntegration().releasePlaudWorkflow(runId);
      return { ok: true };
    }
    return { ok: true, inactive: true, terminalEvent: terminalRunEvents.get(runId) };
  }

  run.stopRequested = true;

  for (let attempt = 0; attempt < 25 && !run.turnId; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    run = activeRuns.get(runId);
    if (!run) return { ok: true };
  }
  if (!run.turnId) {
    return { ok: false, error: "已记录停止请求，正在确认 Codex 的运行状态；确认后会自动停止。" };
  }

  run.stopRequested = true;
  for (const request of [...run.pendingUserInputs.values()]) {
    getCodexClient().cancelUserInput(request.requestId, "用户已停止当前任务。");
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (!activeRuns.has(runId)) return { ok: true };
    try {
      await getCodexClient().request("turn/interrupt", {
        threadId: run.threadId,
        turnId: run.turnId
      });
      for (let waitAttempt = 0; waitAttempt < 30; waitAttempt += 1) {
        if (!activeRuns.has(runId)) return { ok: true };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const unfinished = activeRuns.get(runId);
      if (unfinished?.plaudWorkflowReserved || unfinished?.todoSyncWatchdogProtected) {
        const snapshot = await getCodexClient().request("thread/read", { threadId: unfinished.threadId, includeTurns: true });
        const turn = snapshot?.thread?.turns?.find(item => item.id === unfinished.turnId);
        if (!turn || !["completed", "failed", "stopped"].includes(classifyCodexTurnStatus(turn.status))) {
          return { ok: false, error: unfinished.todoSyncWatchdogProtected
            ? "停止请求已发送，正在确认待办更新状态；确认结束前不会重复更新。"
            : "停止请求已发送，正在确认原录音任务的状态；确认结束前会保留 PLAUD 会话。" };
        }
      }
      if (unfinished) finishRun(unfinished, "stopped");
      return { ok: true };
    } catch (error) {
      if (!activeRuns.has(runId)) return { ok: true };
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("no active turn") || attempt === 4) {
        return { ok: false, error: message };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  return { ok: false, error: "无法停止当前任务。" };
}

async function recoverCodexThread(threadId, request = {}) {
  const normalizedThreadId = String(threadId || "").trim();
  if (!normalizedThreadId) {
    return { ok: false, threadId: "", status: "unknown", error: "Codex 对话 ID 不能为空。" };
  }

  const activeResolution = resolveCodexActiveRun(activeRuns.values(), {
    threadId: normalizedThreadId
  });
  if (activeResolution.ambiguousCandidates.length > 0) {
    appendRuntimeLog("codex-thread-recovery-ambiguous", {
      threadId: boundedRuntimeText(normalizedThreadId, 240),
      candidateCount: activeResolution.ambiguousCandidates.length,
      candidateRunIds: activeResolution.ambiguousCandidates
        .slice(0, 20)
        .map((run) => boundedRuntimeText(run.runId, 240)),
      candidateTurnIds: activeResolution.ambiguousCandidates
        .slice(0, 20)
        .map((run) => boundedRuntimeText(run.turnId, 240))
    });
    return {
      ok: false,
      threadId: normalizedThreadId,
      status: "unknown",
      error: "检测到多个任务共用同一个 Codex 对话，已停止自动恢复以避免把消息绑定到错误任务。"
    };
  }
  const activeRun = activeResolution.run;
  try {
    const response = await getDomiPluginActivationGate().withStableClient(() =>
      getCodexClient().request("thread/read", {
        threadId: normalizedThreadId,
        includeTurns: true
      })
    );
    const turns = Array.isArray(response?.thread?.turns) ? response.thread.turns : [];
    const pendingTurns = activeRun?.retiredTurnIds
      ? turns.filter((turn) => !activeRun.retiredTurnIds.has(turn.id))
      : turns;
    const lastTurn = activeRun
      ? activeRun.turnId
        ? turns.find((turn) => turn.id === activeRun.turnId)
        : pendingTurns.length === 1 ? pendingTurns[0] : undefined
      : turns.at(-1);
    const items = Array.isArray(lastTurn?.items) ? lastTurn.items : [];
    const finalMessage = [...items]
      .reverse()
      .find((item) => item?.type === "agentMessage" && item?.phase === "final_answer");
    const latestMessage = finalMessage || [...items]
      .reverse()
      .find((item) => item?.type === "agentMessage");
    const turnStatus = String(lastTurn?.status || "");
    let status = classifyCodexTurnStatus(turnStatus, Boolean(activeRun));
    let output = latestMessage?.text || activeRun?.output || "";
    let recoveryError = status === "failed"
      ? lastTurn?.error?.message || `Codex turn 状态：${turnStatus || "unknown"}`
      : "";
    const slidesDeliveryPolicy = normalizedSlidesDeliveryPolicy(
      request?.slidesDeliveryPolicy || activeRun?.slidesDeliveryPolicy
    );
    if (status === "completed" && slidesDeliveryPolicy && isSlidesInputRequest(output)) {
      status = "waiting-input";
    }
    if (status === "completed" && slidesDeliveryPolicy) {
      let validation;
      try {
        validation = validateSlidesDeliveryOutput({
          output,
          deliveryPolicy: slidesDeliveryPolicy
        });
      } catch (error) {
        validation = {
          ok: false,
          error: `Slides 交付检查异常：${error instanceof Error ? error.message : String(error)}`
        };
      }
      if (!validation.ok) {
        status = "failed";
        output = "";
        recoveryError = `恢复任务时 Slides 交付未通过质量门：${validation.error} 当前任务需要人工检查，未标记为完成。`;
        appendRuntimeLog("slides-delivery-recovery-gate-failed", {
          threadId: boundedRuntimeText(normalizedThreadId, 240),
          policy: slidesDeliveryPolicy,
          error: boundedRuntimeText(validation.error, 2_000)
        });
      }
    }

    return {
      ok: true,
      runId: activeRun?.runId || "",
      threadId: normalizedThreadId,
      turnId: lastTurn?.id || activeRun?.turnId || "",
      status,
      output,
      error: recoveryError,
      pendingUserInputRequests: activeRun
        ? [...activeRun.pendingUserInputs.values()]
        : []
    };
  } catch (error) {
    // A reopened renderer can safely rebind a run still owned by this main
    // process even when the diagnostic thread/read request is temporarily
    // unavailable. Returning unknown here would let the persistent queue start
    // a second turn for the same thread.
    if (activeRun) {
      return {
        ok: true,
        runId: activeRun.runId,
        threadId: normalizedThreadId,
        turnId: activeRun.turnId || "",
        status: "running",
        output: activeRun.output || "",
        error: "",
        pendingUserInputRequests: [...activeRun.pendingUserInputs.values()]
      };
    }
    return {
      ok: false,
      threadId: normalizedThreadId,
      status: "unknown",
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function bindCodexRun(runId, sender) {
  const normalizedRunId = String(runId || "").trim();
  const run = activeRuns.get(normalizedRunId);
  if (!run) return { ok: false, error: "该任务已经结束，请重新读取最终状态。" };
  if (!sender || sender.isDestroyed()) return { ok: false, error: "当前窗口已经关闭。" };
  // The renderer installs its run context before invoking this handshake. From this point
  // onward no live delta can be delivered to a window that has not registered the run yet.
  run.sender = sender;
  for (const request of run.pendingUserInputs.values()) {
    publishCodexUserInputRequest(run, request);
  }
  return { ok: true };
}

function answerCodexUserInput(sender, request = {}) {
  const runId = String(request.runId || "").trim();
  const requestId = request.requestId;
  if (!runId || !["string", "number"].includes(typeof requestId)) {
    return { ok: false, error: "用户选择请求缺少有效标识。" };
  }
  const key = codexUserInputRequestKey(requestId);
  const run = activeRuns.get(runId);
  if (!run) {
    return resolvedCodexUserInputs.get(key) === runId
      ? { ok: true, duplicate: true }
      : { ok: false, error: "该任务已经结束。" };
  }
  if (!sender || sender.isDestroyed() || run.sender?.id !== sender.id) {
    return { ok: false, error: "当前窗口不能回答该任务的选择请求。" };
  }
  const pending = run.pendingUserInputs.get(key);
  if (!pending) {
    return resolvedCodexUserInputs.get(key) === runId
      ? { ok: true, duplicate: true }
      : { ok: false, error: "该选择请求已结束或不存在。" };
  }
  const result = getCodexClient().answerUserInput(requestId, request.answers);
  return result.ok
    ? result
    : { ok: false, error: result.error || "无法提交当前选择。" };
}

const { createPlaudBackgroundReads } = require("./plaud-background-reads.cjs");
let plaudBackgroundRead;
if (hasSingleInstanceLock) app.whenReady().then(async () => {
  const installation = await maybeInstallApplication({ app, dialog,
    isSafeToInstall: () => hasSingleInstanceLock && activeRuns.size === 0 && startingCodexRunIds.size === 0 && pendingRunPostProcessing.size === 0,
    onEvent: (status, detail) => appendRuntimeLog(`application-installation-${status}`, detail)
  });
  if (!installation.continueStartup) return;
  const checkExports = (reconcile = false) => {
    try {
      const settings = getAppSettings().load().settings;
      if (settings.storageBackend === "local" && documentMirror.enabled(settings.localRepositoryDir))
        documentMirror.kick(settings.localRepositoryDir,reconcile);
    } catch { /* retry after settings or storage recovers */ }
  };
  checkExports(true);
  let exportTick = 0;
  setInterval(() => checkExports(++exportTick % 15 === 0), 60000).unref();
  appendRuntimeLog("app-ready", {
    version: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    brandUserDataMigrated: brandPaths.userDataMigration.migrated,
    brandWorkspaceMigrated: brandPaths.workspaceMigration.migrated
  });
  plaudBackgroundRead = createPlaudBackgroundReads(powerMonitor, () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.webContents.isDestroyed()) win.webContents.send("domi:plaud-wake");
    }
  });
  migrateLegacyDevelopmentWorkspace();
  ensureDemoWorkspace();
  installPdfProtocol();
  installMarkdownAssetProtocol();
  if (process.platform === "darwin") {
    app.dock.setIcon(nativeImage.createFromPath(appIconPath));
  }
  getDesktopNotifications().restoreBadge();
  createWindow();
  getUpdateService().start();
  void ensureCodexRuntimeReady().catch((error) => {
    appendRuntimeLog("codex-runtime-repair-failed", {
      error: error instanceof Error ? error.message : String(error)
    });
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("second-instance", () => {
  const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

async function drainRunPostProcessing(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (pendingRunPostProcessing.size > 0 && Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, remaining);
      void Promise.allSettled([...pendingRunPostProcessing]).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return pendingRunPostProcessing.size;
}

app.on("before-quit", (event) => {
  appendRuntimeLog("app-before-quit");
  if (applicationQuitFlushComplete) return;
  event.preventDefault();
  if (applicationQuitFlushStarted) return;
  applicationQuitFlushStarted = true;
  void (async () => {
    const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
    if (activeRuns.size > 0 && windows[0]) {
      const choice = await dialog.showMessageBox(windows[0], {
        type: "question",
        title: "退出 domi？",
        message: `还有 ${activeRuns.size} 个任务正在运行。`,
        detail: "完全退出会停止这些任务；如需任务继续，请只关闭窗口，不要退出 domi。",
        buttons: ["取消退出", "退出并停止任务"],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      });
      if (choice.response !== 1) {
        applicationQuitFlushStarted = false;
        return;
      }
    }

    const flushResults = await Promise.all(
      windows.map((win) => requestRendererFlush(win, "app-quit"))
    );
    const failed = flushResults.find((result) => !result.ok);
    if (failed) {
      applicationQuitFlushStarted = false;
      if (windows[0] && !windows[0].isDestroyed()) {
        await dialog.showMessageBox(windows[0], {
          type: "warning",
          title: "尚未安全保存",
          message: "domi 已取消退出。",
          detail: failed.error || "请处理页面中的保存错误后再试。",
          buttons: ["返回继续处理"],
          noLink: true
        });
      }
      return;
    }

    const remaining = await drainRunPostProcessing();
    appendRuntimeLog("app-postprocess-drained", { remaining });
    domiPluginActivationGate?.dispose();
    await domiPluginActivationGate?.pending?.catch((error) => {
      appendRuntimeLog("domi-plugin-shutdown-drain", codexCheckFailureDetails(error, "plugin/shutdown"));
    });
    plaudRecallService.close();
    await domiIntegration?.shutdownAllPlaudOperations("app-quit");
    await domiIntegration?.closeIndustryOverviews();
    await documentSearchService?.close();
    updateService?.stop();
    await codexClient?.close();
    if (remaining === 0) stateStore?.close();
    applicationQuitFlushComplete = true;
    app.quit();
  })();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

ipcMain.on("app:renderer-report", (_event, payload) => {
  const kind = [
    "error",
    "unhandled-rejection",
    "react-boundary",
    "section-boundary",
    "document-operation",
    "codex-run",
    "markdown-editor-boundary",
    "markdown-editor-operation",
    "workflow-metric"
  ].includes(payload?.kind)
    ? payload.kind
    : "error";
  appendRuntimeLog("renderer-report", {
    kind,
    message: boundedRuntimeText(payload?.message, 4_000),
    stack: boundedRuntimeText(payload?.stack, 12_000),
    source: boundedRuntimeText(payload?.source, 1_000),
    line: Number.isFinite(payload?.line) ? payload.line : undefined,
    column: Number.isFinite(payload?.column) ? payload.column : undefined
  });
});

ipcMain.handle("app:notify", (_event, request = {}) => getDesktopNotifications().notify(request));
ipcMain.handle("app:consume-pending-notification", () => getDesktopNotifications().consumePendingNotification());
ipcMain.handle("app:set-unread-task-count", (_event, count) => getDesktopNotifications().setUnreadTaskCount(count));

ipcMain.handle("codex:model-catalog", (_event, onDemand) => refreshCodexCatalog(onDemand === true));
ipcMain.handle("codex:check", (_event, request) => runCodexCheckCached(request));
ipcMain.handle("codex:run", (event, payload) => runCodex(event.sender, payload));
ipcMain.handle("codex:stop", (_event, runId) => stopCodex(runId));
ipcMain.handle("codex:recover-thread", (_event, threadId, request) => recoverCodexThread(threadId, request));
ipcMain.handle("codex:bind-run", (event, runId) => bindCodexRun(runId, event.sender));
ipcMain.handle("codex:answer-user-input", (event, request) =>
  answerCodexUserInput(event.sender, request)
);
ipcMain.handle("skill-hub:list", () => {
  const result = getSkillHubService().listImported();
  const activation = result.changed ? activateImportedSkillsWhenSafe()
    : skillHubCodexReloadPending ? "after-current-tasks" : "unchanged";
  return { ...result, activation };
});
ipcMain.handle("skill-hub:scan", () => {
  const result = getSkillHubService().scan();
  const activation = result.changed ? activateImportedSkillsWhenSafe()
    : skillHubCodexReloadPending ? "after-current-tasks" : "unchanged";
  return { ...result, activation };
});
ipcMain.handle("skill-hub:import", (_event, request) => {
  const result = getSkillHubService().import(request);
  const activation = result.changed || result.imported?.length
    ? activateImportedSkillsWhenSafe()
    : skillHubCodexReloadPending ? "after-current-tasks" : "unchanged";
  return { ...result, activation };
});
ipcMain.handle("skill-hub:manage", (_event, request) => {
  const result = getSkillHubService().manage(request);
  return { ...result, activation: result.changed ? activateImportedSkillsWhenSafe() : "unchanged" };
});
ipcMain.handle("settings:load", () => ({ ok: true, ...getAppSettings().load() }));
ipcMain.handle("settings:save", (_event, request) => saveRuntimeSettings(request));
ipcMain.handle("settings:select-directory", (event, currentPath) =>
  selectLocalDirectory(event.sender, currentPath)
);
ipcMain.handle("settings:install-codex", () => installCodexCli());
ipcMain.handle("settings:codex-runtime-status", () => codexRuntimeStatus());
ipcMain.handle("settings:update-codex-runtime", () => updateCodexRuntime());
ipcMain.handle("settings:rollback-codex-runtime", () => rollbackCodexRuntime());
ipcMain.handle("settings:configure-relay", async (event, request = {}) => {
  const requestId = normalizeConnectionTestRequestId(request?.requestId);
  const cancelOnRendererExit = () => codexConnectionTests.cancel(requestId);
  event.sender.once("destroyed", cancelOnRendererExit);
  try {
    return await configureCodexRelay({ ...request, requestId });
  } finally {
    event.sender.removeListener("destroyed", cancelOnRendererExit);
  }
});
ipcMain.handle("settings:test-codex", async (event, request = {}) => {
  const requestId = normalizeConnectionTestRequestId(request?.requestId);
  const cancelOnRendererExit = () => codexConnectionTests.cancel(requestId);
  event.sender.once("destroyed", cancelOnRendererExit);
  try {
    return await testCodexConnection({ ...request, requestId });
  } finally {
    event.sender.removeListener("destroyed", cancelOnRendererExit);
  }
});
ipcMain.handle("settings:cancel-codex-test", (_event, request) => cancelCodexConnectionTest(request));
ipcMain.handle("settings:chatgpt-login", () => startChatGptLogin());
ipcMain.handle("settings:diagnose", () => runSystemDiagnostics());
ipcMain.handle("settings:export-diagnostics", (event, report) =>
  exportSystemDiagnostics(event.sender, report)
);
ipcMain.handle("update:status", () => getUpdateService().snapshot());
ipcMain.handle("update:check", () => getUpdateService().check());
ipcMain.handle("update:download", async () => {
  const status = await getUpdateService().download();
  if (status.state === "downloaded") requestSafeUpdateInstall();
  return getUpdateService().snapshot();
});
ipcMain.handle("update:install", () => requestSafeUpdateInstall());
ipcMain.handle("files:select", (event, workspacePath, entityRequest) =>
  selectLocalFiles(event.sender, workspacePath, entityRequest)
);
ipcMain.handle("files:import", (_event, sourcePaths, workspacePath, entityRequest, sourceNames) =>
  importLocalFiles(workspacePath, sourcePaths, entityRequest, sourceNames)
);
ipcMain.handle("files:import-data", (_event, files, workspacePath, entityRequest) =>
  importLocalFileData(workspacePath, files, entityRequest)
);
ipcMain.handle("files:discard-staged", (_event, filePath) =>
  discardManagedStagingAttachment(filePath)
);
ipcMain.handle("resource:open", (_event, resource) => openResource(resource));
ipcMain.handle("markdown:open-external", (_event, resource) =>
  openMarkdownExternally(resource)
);
ipcMain.handle("document-library:list", (_event, request) => readDocumentLibrary(request));
ipcMain.handle("document-library:search", (_event, request) => searchDocumentLibrary(request));
ipcMain.handle("document-library:create", (_event, request) =>
  createDocumentLibraryItem(request)
);
ipcMain.handle("markdown:read", (_event, request) => readMarkdownDocument(request));
ipcMain.handle("markdown:save", (_event, request) => saveMarkdownDocument(request));
ipcMain.handle("markdown:rename", (_event, request) => renameMarkdownDocument(request));
ipcMain.handle("markdown:image-preview", (_event, request) => resolveMarkdownImagePreview(request));
ipcMain.handle("markdown:image-save", (_event, request) => saveMarkdownImage(request));
ipcMain.handle("markdown:copy", (_event, request) => copyMarkdownDocument(request));
ipcMain.handle("pdf:read", (_event, request) => readPdfDocument(request));
ipcMain.handle("domi:entity-workspace", async (_event, request) => {
  try {
    return await resolveCanonicalEntityWorkspace(request, {
      repairMissing: request?.repairMissing === true
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:entity-materials", async (_event, request) => {
  try {
    const cacheKey = `domi:entity-materials:${JSON.stringify(request || {})}`;
    const materials = await serviceCoordinator.run(
      cacheKey,
      () => getDomiIntegration().entityMaterials(request),
      { ttlMs: 30_000, retries: 1 }
    );
    return { ok: true, materials };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle("storage:load", (_event, defaultState) => {
  const result = getStateStore().load(defaultState);
  return { ok: true, ...result };
});

ipcMain.handle("storage:save", (_event, state) => {
  const result = getStateStore().save(state);
  return { ok: true, ...result };
});

ipcMain.handle("storage:save-patch", (_event, patch) => {
  const result = getStateStore().savePatch(patch);
  return { ok: true, ...result };
});

ipcMain.handle("workspace:create", (_event, { projectId, projectName }) => {
  const workspacePath = getStateStore().ensureProjectWorkspace(projectId, projectName);
  return { ok: true, workspacePath };
});

ipcMain.handle("workspace:open", async (_event, requestedWorkspacePath) => {
  ensureDemoWorkspace();
  const workspacePath = validCodexWorkspace(requestedWorkspacePath) || demoWorkspace;
  const error = await shell.openPath(workspacePath);
  return { ok: !error, error, workspacePath };
});

ipcMain.handle("domi:cache", () => getDomiIntegration().loadCache());
ipcMain.handle("domi:industry-overviews", (_event, request = {}) => require("./industry-overview-service.cjs").loadIndustryOverviews(
  () => getDomiIntegration().refreshIndustryOverviews(request)
));
ipcMain.handle("domi:database-list", async (_event, request = {}) => {
  try {
    return await serviceCoordinator.run(
      "domi:database-list",
      () => getDomiIntegration().databaseSnapshot(),
      {
        force: request?.fresh === true,
        ttlMs: 5_000,
        retries: 0,
        allowStale: false,
        isSuccess: (value) => value?.ok !== false
      }
    );
  } catch (error) {
    return {
      ok: false,
      editable: false,
      projects: [],
      people: [],
      news: [],
      taxonomy: { domains: [], customSubdomains: [] },
      classificationReviews: [],
      error: error instanceof Error ? error.message : String(error)
    };
  }
});
ipcMain.handle("domi:database-update", async (_event, request) => {
  try {
    const result = await getDomiIntegration().updateDatabaseRecord(request);
    if (result.ok) {
      serviceCoordinator.invalidate("domi:database-list");
      serviceCoordinator.invalidate("domi:weekly-news:");
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:database-update-patch", async (_event, request) => {
  try {
    const result = await getDomiIntegration().updateDatabaseRecordPatch(request);
    if (result.ok) {
      serviceCoordinator.invalidate("domi:database-list");
      serviceCoordinator.invalidate("domi:weekly-news:");
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:database-preview", async (_event, request) => {
  try {
    return await getDomiIntegration().previewDatabaseRecord(request);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:database-delete", async (_event, request) => {
  try {
    const result = await getDomiIntegration().deleteDatabaseRecord(request);
    if (result.ok) {
      serviceCoordinator.invalidate("domi:database-list");
      serviceCoordinator.invalidate("domi:weekly-news:");
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:database-classify", async (_event, request) => {
  try {
    const result = getDomiIntegration().classifyDatabaseProject(request);
    if (result.ok) {
      serviceCoordinator.invalidate("domi:database-list");
      serviceCoordinator.invalidate("domi:weekly-news:");
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:status", async () => {
  try {
    const health = await serviceCoordinator.run(
      "domi:status",
      () => getDomiIntegration().status(),
      { ttlMs: 30_000, retries: 1 }
    );
    return { ok: true, health };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:feishu-setup-status", async (_event, request) => {
  try {
    return await getDomiIntegration().feishuSetupStatus(request);
  } catch {
    return {
      ok: false,
      connected: false,
      configured: false,
      cliAvailable: false,
      userName: "",
      error: "无法检查飞书连接状态，请重试。"
    };
  }
});
ipcMain.handle("domi:feishu-setup-start-auth", async () => {
  try {
    const result = await getDomiIntegration().startFeishuSetupAuth();
    if (!result.ok || !/^https:\/\//i.test(String(result.verificationUrl || ""))) return result;
    await shell.openExternal(result.verificationUrl);
    return { ...result, verificationOpened: true };
  } catch {
    return { ok: false, error: "无法打开飞书授权页，请检查默认浏览器后重试。" };
  }
});
ipcMain.handle("domi:feishu-setup-complete-auth", async (_event, request) => {
  try {
    return await getDomiIntegration().completeFeishuSetupAuth(request);
  } catch {
    return {
      ok: false,
      connected: false,
      configured: false,
      cliAvailable: true,
      userName: "",
      error: "飞书授权尚未完成或已过期，请重新连接。"
    };
  }
});
ipcMain.handle("domi:feishu-setup-provision", async () => {
  return {
    ok: false,
    error: "飞书现在是可选知识外挂，不再创建 Base 或切换主资料库。连接账号后可按指令搜索知识库、创建或编辑飞书文档。"
  };
});
ipcMain.handle("domi:weekly-news", async (_event, request) => {
  try {
    const normalizedRequest = {
      days: Number(request?.days) || 7,
      limit: Number(request?.limit) || 100,
      page: Number(request?.page) || 0,
      cacheOnly: Boolean(request?.cacheOnly)
    };
    return await serviceCoordinator.run(
      `domi:weekly-news:${JSON.stringify(normalizedRequest)}`,
      () => getDomiIntegration().weeklyNews(normalizedRequest),
      {
        ttlMs: normalizedRequest.cacheOnly ? 2_000 : 10_000,
        retries: normalizedRequest.cacheOnly ? 0 : 1,
        isSuccess: (value) => value?.ok !== false || value?.fromCache
      }
    );
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:weekly-news-checkpoint", (_event, request) => {
  const result = getDomiIntegration().recordWeeklyNewsRadarCheckpoint(request);
  if (result.ok) serviceCoordinator.invalidate("domi:weekly-news:");
  return result;
});
ipcMain.handle("domi:sourcing-list", () => getSourcingService().list());
ipcMain.handle("domi:sourcing-configure", (_event, request) => getSourcingService().configure(request));
ipcMain.handle("domi:sourcing-review", (_event, request) => getSourcingService().review(request));
ipcMain.handle("domi:sourcing-search-library", (_event, request) => getSourcingService().searchLibrary(request));
ipcMain.handle("domi:sourcing-begin", (_event, request) => getSourcingService().begin(request));
ipcMain.handle("domi:sourcing-finish", (_event, request) => getSourcingService().finish(request));
ipcMain.handle("domi:radar-source-list", () => {
  try {
    return getDomiIntegration().listRadarSources();
  } catch (error) {
    return { ok: false, sources: [], jobs: [], updatedAt: Date.now(), error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:radar-source-save", (_event, request) => {
  try {
    const result = getDomiIntegration().saveRadarSource(request);
    serviceCoordinator.invalidate("domi:radar-source-sync:");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:radar-source-bulk-import", (_event, request) => {
  try {
    const result = getDomiIntegration().radarSourceService.bulkImport(request);
    if (Number(result?.stats?.importedCount) > 0) {
      serviceCoordinator.invalidate("domi:radar-source-sync:");
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      previewOnly: request?.previewOnly === true,
      format: "list",
      stats: {
        totalRows: 0,
        validCount: 0,
        duplicateCount: 0,
        invalidCount: 0,
        blankCount: 0,
        existingCount: 0,
        importableCount: 0,
        importedCount: 0
      },
      items: [],
      previewTruncated: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
});
ipcMain.handle("domi:radar-source-delete", (_event, request) => {
  try {
    const result = getDomiIntegration().deleteRadarSource(request);
    serviceCoordinator.invalidate("domi:radar-source-sync:");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:radar-source-sync", async (_event, request) => {
  try {
    const sourceId = String(request?.sourceId || "");
    return await serviceCoordinator.run(
      `domi:radar-source-sync:${sourceId || "all"}`,
      () => getDomiIntegration().syncRadarSources(request),
      { force: request?.fresh === true, ttlMs: 30_000, retries: 0, allowStale: false }
    );
  } catch (error) {
    return { ok: false, sources: [], jobs: [], results: [], updatedAt: Date.now(), error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:podcast-progress", async (_event, request) => {
  try {
    return await getDomiIntegration().updatePodcastProgress(request, {
      activeRunIds: new Set([...activeRuns.keys(), ...startingCodexRunIds])
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:podcast-process", async (_event, request) => {
  try {
    const jobId = String(request?.jobId || "");
    const result = await serviceCoordinator.run(
      `domi:podcast-process:${jobId}`,
      () => getDomiPluginActivationGate().withStableClient(() => getDomiIntegration().processPodcastEpisode(request)),
      { force: true, retries: 0, allowStale: false }
    );
    serviceCoordinator.invalidate("domi:plaud-list");
    serviceCoordinator.invalidate("domi:radar-source-sync:");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:todo-daily-status", () => {
  try {
    return todoDailyRuntimeStatus(todoDailyRepositoryIdentity());
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:todo-sync-claim", (_event, request) => {
  try {
    const repositoryIdentity = todoDailyRepositoryIdentity();
    const status = todoDailyRuntimeStatus(repositoryIdentity);
    if (activeRuns.size > 0 || startingCodexRunIds.size > 0 || pendingRunPostProcessing.size > 0) {
      return { ...status, claimed: false, token: null, reason: "busy" };
    }
    return { ...getTodoDailyScheduler().claim({ repositoryIdentity, trigger: request?.trigger }), repositoryIdentity };
  } catch (error) {
    return { ok: false, claimed: false, token: null, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:todo-sync-finish", (_event, request) => {
  try {
    const repositoryIdentity = String(request?.repositoryIdentity || "");
    if (!/^[a-f0-9]{64}$/.test(repositoryIdentity)) throw new Error("无法确认待办更新所属资料库。");
    return { ...getTodoDailyScheduler().finish({
      repositoryIdentity, token: request?.token, success: request?.success
    }), repositoryIdentity };
  } catch (error) {
    return { ok: false, accepted: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:task-list", async (_event, request) => {
  try {
    const normalizedRequest = {
      cacheOnly: Boolean(request?.cacheOnly),
      fresh: request?.fresh === true
    };
    return await serviceCoordinator.run(
      `domi:task-list:${normalizedRequest.cacheOnly ? "cache" : "fresh"}`,
      () => getDomiIntegration().taskBoard(normalizedRequest),
      {
        ttlMs: normalizedRequest.cacheOnly ? 2_000 : 10_000,
        retries: normalizedRequest.cacheOnly ? 0 : 1,
        force: normalizedRequest.fresh,
        allowStale: true,
        isSuccess: (value) => value?.ok !== false || value?.stale
      }
    );
  } catch (error) {
    return { ok: false, configured: true, stale: false, tasks: [], error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:task-update", async (_event, request) => {
  try {
    const result = await getDomiIntegration().updateTask(request);
    serviceCoordinator.invalidate("domi:task-list:");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:plaud-login", async (_event, request) => {
  plaudRecallService.close();
  try {
    return await getDomiIntegration().loginPlaud(request);
  } catch (error) {
    return { ok: false, connected: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:plaud-connection", async (_event, request) => {
  try {
    return await getDomiIntegration().plaudConnection(request);
  } catch (error) {
    return { ok: false, connected: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:plaud-disconnect", async (_event, request) => {
  plaudRecallService.close();
  try {
    const result = await getDomiIntegration().disconnectPlaud(request);
    serviceCoordinator.invalidate("domi:plaud-list");
    serviceCoordinator.invalidate("domi:status");
    return result;
  } catch (error) {
    return { ok: false, connected: false, error: error instanceof Error ? error.message : String(error) };
  }
});
function plaudContextFailure(request, error) {
  return { ok: false, fileId: String(request?.fileId || ""),
    errorCode: /^PLAUD_[A-Z_]+$/.test(String(error?.code || "")) ? error.code : "PLAUD_CONTEXT_UNAVAILABLE",
    error: error instanceof Error ? error.message : "暂时无法读取会议信息，已保留填写内容。" };
}

ipcMain.handle("domi:plaud-context-prepare", async (_event, request) => {
  try {
    return await getDomiPluginActivationGate().withStableClient(() => getDomiIntegration().preparePlaudContext(request));
  } catch (error) { return plaudContextFailure(request, error); }
});
ipcMain.handle("domi:plaud-context-draft", async (_event, request) => {
  if (updateRestartPreparing) return { ok: false, fileId: String(request?.fileId || ""), error: "正在安全重启，填写内容会在重新打开后恢复。" };
  try {
    return await getDomiPluginActivationGate().withStableClient(() => getDomiIntegration().savePlaudContextDraft(request));
  } catch (error) { return plaudContextFailure(request, error); }
});
ipcMain.handle("domi:plaud-context-submit", async (_event, request) => {
  if (updateRestartPreparing) return { ok: false, fileId: String(request?.fileId || ""), error: "正在安全重启，填写内容会在重新打开后恢复。" };
  try {
    const result = await getDomiPluginActivationGate().withStableClient(() => getDomiIntegration().savePlaudContext(request));
    if (result.ok) {
      plaudRecallService.cancel(`${request.accountScope}:${request.fileId}:${request.expectedTranscriptSha256}`);
      serviceCoordinator.invalidate("domi:plaud-list");
    }
    return result;
  } catch (error) { return plaudContextFailure(request, error); }
});
ipcMain.handle("domi:plaud-context-recall", async (_event, request) => {
  const startedAt = Date.now();
  if (updateRestartPreparing || applicationQuitFlushStarted) return { ok: false, fileId: String(request?.fileId || "") };
  try {
    const integration = getDomiIntegration();
    const binding = { fileId: request?.fileId, accountScope: request?.accountScope,
      transcriptSha256: request?.expectedTranscriptSha256 };
    const key = `${binding.accountScope}:${binding.fileId}:${binding.transcriptSha256}`;
    return await plaudRecallService.runTask(key, async ({ signal, generate }) => {
      const prepared = await getDomiPluginActivationGate().withStableClient(() => {
        signal.throwIfAborted();
        return integration.preparePlaudRecall(binding);
      });
      signal.throwIfAborted();
      if (!prepared.ok) return prepared;
      if (prepared.cachedRecall?.summary) {
        return { ok: true, ...binding, recall: prepared.cachedRecall };
      }
      const recall = await generate({
        sourceText: prepared.sourceText, runtimeProvider: () => getPreparedCodexRuntime(), version: app.getVersion()
      });
      signal.throwIfAborted();
      const saved = await getDomiPluginActivationGate().withStableClient(() => {
        signal.throwIfAborted();
        return integration.savePlaudRecall({ ...binding, recallSummary: recall.summary, recall });
      });
      signal.throwIfAborted();
      if (!saved.ok) return saved;
      appendRuntimeLog("plaud-recall-performance", { durationMs: Date.now() - startedAt, outcome: "ready" });
      return { ok: true, ...binding, recall };
    });
  } catch (error) {
    appendRuntimeLog("plaud-recall-performance", { durationMs: Date.now() - startedAt,
      outcome: "source-fallback", errorCode: /^PLAUD_[A-Z_]+$/.test(String(error?.code || "")) ? error.code : "PLAUD_RECALL_UNAVAILABLE" });
    return plaudContextFailure(request, error);
  }
});

ipcMain.handle("domi:plaud-list", async (_event, request) => {
  try {
    const integration = getDomiIntegration();
    // Startup restoration is pure local I/O. It must never join a remote read
    // already in progress or wait for Codex/plugin activation.
    if (request?.cacheOnly === true) {
      return await integration.plaudQueue({ cacheOnly: true,
        offset: Math.min(Math.max(Number(request?.offset) || 0, 0), 10_000),
        limit: Math.min(Math.max(Number(request?.limit) || 50, 1), 100) });
    }
    if (integration.plaudReaderPaused()) return integration.pausedPlaudSnapshot();
    const readerScope = integration.plaudRecoveryScope();
    const fresh = request?.fresh === true;
    const limit = Math.min(Math.max(Number(request?.limit) || 50, 1), 100);
    const offset = Math.min(Math.max(Number(request?.offset) || 0, 0), 10_000);
    const read = () => serviceCoordinator.run(
      `domi:plaud-list:${readerScope}:${fresh ? "fresh" : "cached"}:${offset}:${limit}`,
      () => integration.plaudQueue({ offset, limit, fresh }),
      {
        ttlMs: 15_000,
        retries: 0,
        force: fresh,
        allowStale: false,
        ttlForValue: (value) => value?.ok && !value?.stale ? 15_000 : 0
      }
    );
    return await (request?.automatic ? plaudBackgroundRead(read) : read());
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:plaud-workflow-completion", async (_event, request) => {
  try {
    return await getDomiPluginActivationGate().withStableClient(() =>
      getDomiIntegration().plaudWorkflowCompletion(request)
    );
  } catch {
    return { ok: false, fileId: String(request?.fileId || ""),
      errorCode: "PLAUD_WORKFLOW_STATE_UNAVAILABLE", error: "无法核验本地录音工作流状态。" };
  }
});
ipcMain.handle("domi:plaud-sync", async (_event, request = {}) => {
  try {
    const integration = getDomiIntegration();
    if (request.expectedRecoveryScope && request.expectedRecoveryScope !== integration.plaudRecoveryScope()) {
      return integration.syncPlaud(request);
    }
    const result = await serviceCoordinator.run(
      "domi:plaud-sync",
      () => getDomiPluginActivationGate().withStableClient(() => integration.syncPlaud(request)),
      // A structured partial/failure result carries per-record progress. Keep
      // it intact instead of reducing it to one thrown error and losing paths.
      { force: true, allowStale: false, retries: 0 }
    );
    serviceCoordinator.invalidate("domi:plaud-list");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:plaud-resume", async () => {
  try {
    const result = await plaudBackgroundRead(() => serviceCoordinator.run(
      "domi:plaud-resume",
      () => getDomiPluginActivationGate().withStableClient(() => getDomiIntegration().resumePlaudTranscripts()),
      { force: true, allowStale: false, retries: 0 }
    ));
    serviceCoordinator.invalidate("domi:plaud-list");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:plaud-rename", async (_event, request) => {
  try {
    const result = await getDomiIntegration().renamePlaud(request);
    serviceCoordinator.invalidate("domi:plaud-list");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:plaud-delete", async (_event, request) => {
  try {
    const result = await getDomiIntegration().deletePlaud(request);
    serviceCoordinator.invalidate("domi:plaud-list");
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("domi:sync", async (_event, request = {}) => {
  const reindex = request?.reindex === true;
  try {
    const result = await serviceCoordinator.run(
      reindex ? "domi:reindex" : "domi:sync",
      () => getDomiPluginActivationGate().withStableClient(() => getDomiIntegration().sync({ reindex })),
      { force: true, allowStale: false, retries: 0 }
    );
    serviceCoordinator.invalidate("domi:status");
    serviceCoordinator.invalidate("domi:entity-materials:");
    return result;
  } catch (error) {
    const cached = getDomiIntegration().loadCache();
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      snapshot: cached.snapshot,
      updatedAt: cached.updatedAt
    };
  }
});
ipcMain.handle("domi:migration-preview", async () => {
  return {
    ok: false,
    error: "domi 不再把本地资料迁移为飞书主库；本地 SQLite + Markdown 始终是管理基础。"
  };
});
