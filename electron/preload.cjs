const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("workbench", {
  refreshCodexCatalog: (onDemand) => ipcRenderer.invoke("codex:model-catalog", onDemand),
  checkCodex: (options) => ipcRenderer.invoke("codex:check", options),
  onDomiPluginState: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on("codex:plugin-state", handler);
    return () => ipcRenderer.removeListener("codex:plugin-state", handler);
  },
  loadSettings: () => ipcRenderer.invoke("settings:load"),
  saveSettings: (request) => ipcRenderer.invoke("settings:save", request),
  selectDirectory: (currentPath) => ipcRenderer.invoke("settings:select-directory", currentPath),
  installCodex: () => ipcRenderer.invoke("settings:install-codex"),
  getCodexRuntimeStatus: () => ipcRenderer.invoke("settings:codex-runtime-status"),
  updateCodexRuntime: () => ipcRenderer.invoke("settings:update-codex-runtime"),
  rollbackCodexRuntime: () => ipcRenderer.invoke("settings:rollback-codex-runtime"),
  configureCodexRelay: (request) => ipcRenderer.invoke("settings:configure-relay", request),
  testCodexConnection: (request) => ipcRenderer.invoke("settings:test-codex", request),
  cancelCodexConnectionTest: (request) => ipcRenderer.invoke("settings:cancel-codex-test", request),
  startChatGPTLogin: () => ipcRenderer.invoke("settings:chatgpt-login"),
  runDiagnostics: () => ipcRenderer.invoke("settings:diagnose"),
  exportDiagnostics: (report) => ipcRenderer.invoke("settings:export-diagnostics", report),
  reportRendererIssue: (report) => ipcRenderer.send("app:renderer-report", report),
  getUpdateStatus: () => ipcRenderer.invoke("update:status"),
  checkForUpdates: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  runCodex: (payload) => ipcRenderer.invoke("codex:run", payload),
  stopCodex: (runId) => ipcRenderer.invoke("codex:stop", runId),
  recoverCodexThread: (threadId, request) => ipcRenderer.invoke("codex:recover-thread", threadId, request),
  bindCodexRun: (runId) => ipcRenderer.invoke("codex:bind-run", runId),
  answerCodexUserInput: (request) => ipcRenderer.invoke("codex:answer-user-input", request),
  listSkillHub: () => ipcRenderer.invoke("skill-hub:list"),
  scanSkillHub: () => ipcRenderer.invoke("skill-hub:scan"),
  importSkillHub: (request) => ipcRenderer.invoke("skill-hub:import", request),
  manageSkillHub: (request) => ipcRenderer.invoke("skill-hub:manage", request),
  selectFiles: (workspacePath, entityRequest) => ipcRenderer.invoke("files:select", workspacePath, entityRequest),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  importFiles: (sourcePaths, workspacePath, entityRequest, sourceNames) => ipcRenderer.invoke("files:import", sourcePaths, workspacePath, entityRequest, sourceNames),
  importFileData: (files, workspacePath, entityRequest) => ipcRenderer.invoke("files:import-data", files, workspacePath, entityRequest),
  discardStagedAttachment: (filePath) => ipcRenderer.invoke("files:discard-staged", filePath),
  openResource: (resource) => ipcRenderer.invoke("resource:open", resource),
  openMarkdownExternal: (resource) => ipcRenderer.invoke("markdown:open-external", resource),
  showNotification: (request) => ipcRenderer.invoke("app:notify", request),
  onNotificationClicked: (callback) => {
    const handler = (_event, target) => callback(target);
    ipcRenderer.on("app:notification-clicked", handler);
    return () => ipcRenderer.removeListener("app:notification-clicked", handler);
  },
  consumePendingNotification: () => ipcRenderer.invoke("app:consume-pending-notification"),
  setUnreadTaskCount: (count) => ipcRenderer.invoke("app:set-unread-task-count", count),
  onPrepareClose: (callback) => {
    const handler = async (_event, request) => {
      let result;
      try {
        result = await callback(request);
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      ipcRenderer.send("app:prepare-close-result", {
        requestId: request?.requestId,
        ...result
      });
    };
    ipcRenderer.on("app:prepare-close", handler);
    return () => ipcRenderer.removeListener("app:prepare-close", handler);
  },
  listDocumentLibrary: (request) => ipcRenderer.invoke("document-library:list", request),
  searchDocumentLibrary: (request) => ipcRenderer.invoke("document-library:search", request),
  createDocumentLibraryEntry: (request) => ipcRenderer.invoke("document-library:create", request),
  readMarkdown: (request) => ipcRenderer.invoke("markdown:read", request),
  saveMarkdown: (request) => ipcRenderer.invoke("markdown:save", request),
  renameMarkdown: (request) => ipcRenderer.invoke("markdown:rename", request),
  resolveMarkdownImage: (request) => ipcRenderer.invoke("markdown:image-preview", request),
  saveMarkdownImage: (request) => ipcRenderer.invoke("markdown:image-save", request),
  copyMarkdown: (request) => ipcRenderer.invoke("markdown:copy", request),
  readPdf: (request) => ipcRenderer.invoke("pdf:read", request),
  loadState: (defaultState) => ipcRenderer.invoke("storage:load", defaultState),
  saveState: (state) => ipcRenderer.invoke("storage:save", state),
  saveStatePatch: (patch) => ipcRenderer.invoke("storage:save-patch", patch),
  createProjectWorkspace: (request) => ipcRenderer.invoke("workspace:create", request),
  openWorkspace: (workspacePath) => ipcRenderer.invoke("workspace:open", workspacePath),
  loadDomiCache: () => ipcRenderer.invoke("domi:cache"),
  checkDomi: () => ipcRenderer.invoke("domi:status"),
  getFeishuSetupStatus: (request) => ipcRenderer.invoke("domi:feishu-setup-status", request),
  startFeishuSetupAuth: () => ipcRenderer.invoke("domi:feishu-setup-start-auth"),
  completeFeishuSetupAuth: (request) => ipcRenderer.invoke("domi:feishu-setup-complete-auth", request),
  provisionFeishuSetup: () => ipcRenderer.invoke("domi:feishu-setup-provision"),
  syncDomi: (request = {}) => ipcRenderer.invoke("domi:sync", request),
  refreshIndustryOverviews: (request) => ipcRenderer.invoke("domi:industry-overviews", request),
  listDomiDatabase: (request) => ipcRenderer.invoke("domi:database-list", request),
  updateDomiDatabaseRecord: (request) => ipcRenderer.invoke("domi:database-update", request),
  updateDomiDatabaseRecordPatch: (request) => ipcRenderer.invoke("domi:database-update-patch", request),
  previewDomiDatabaseRecord: (request) => ipcRenderer.invoke("domi:database-preview", request),
  deleteDomiDatabaseRecord: (request) => ipcRenderer.invoke("domi:database-delete", request),
  classifyDomiDatabaseProject: (request) => ipcRenderer.invoke("domi:database-classify", request),
  previewStorageMigration: () => ipcRenderer.invoke("domi:migration-preview"),
  listWeeklyNews: (request) => ipcRenderer.invoke("domi:weekly-news", request),
  saveWeeklyNewsCheckpoint: (request) => ipcRenderer.invoke("domi:weekly-news-checkpoint", request),
  listSourcing: () => ipcRenderer.invoke("domi:sourcing-list"),
  configureSourcing: (request) => ipcRenderer.invoke("domi:sourcing-configure", request),
  reviewSourcing: (request) => ipcRenderer.invoke("domi:sourcing-review", request),
  searchSourcingLibrary: (request) => ipcRenderer.invoke("domi:sourcing-search-library", request),
  beginSourcing: (request) => ipcRenderer.invoke("domi:sourcing-begin", request),
  finishSourcing: (request) => ipcRenderer.invoke("domi:sourcing-finish", request),
  listRadarSources: () => ipcRenderer.invoke("domi:radar-source-list"),
  saveRadarSource: (request) => ipcRenderer.invoke("domi:radar-source-save", request),
  bulkImportRadarSources: (request) => ipcRenderer.invoke("domi:radar-source-bulk-import", request),
  deleteRadarSource: (request) => ipcRenderer.invoke("domi:radar-source-delete", request),
  syncRadarSources: (request) => ipcRenderer.invoke("domi:radar-source-sync", request),
  processPodcastEpisode: (request) => ipcRenderer.invoke("domi:podcast-process", request),
  updatePodcastProgress: (request) => ipcRenderer.invoke("domi:podcast-progress", request),
  listDomiTasks: (request) => ipcRenderer.invoke("domi:task-list", request),
  todoDailyStatus: () => ipcRenderer.invoke("domi:todo-daily-status"),
  claimTodoSync: (request) => ipcRenderer.invoke("domi:todo-sync-claim", request),
  finishTodoSync: (request) => ipcRenderer.invoke("domi:todo-sync-finish", request),
  updateDomiTask: (request) => ipcRenderer.invoke("domi:task-update", request),
  loginPlaud: (request) => ipcRenderer.invoke("domi:plaud-login", request),
  checkPlaudConnection: (request) => ipcRenderer.invoke("domi:plaud-connection", request),
  disconnectPlaud: (request) => ipcRenderer.invoke("domi:plaud-disconnect", request),
  listPlaud: (request) => ipcRenderer.invoke("domi:plaud-list", request),
  syncPlaud: (request) => ipcRenderer.invoke("domi:plaud-sync", request),
  resumePlaudTranscripts: () => ipcRenderer.invoke("domi:plaud-resume"),
  onPlaudWake: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("domi:plaud-wake", handler);
    return () => ipcRenderer.removeListener("domi:plaud-wake", handler);
  },
  onPlaudReaderAvailability: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("domi:plaud-reader-availability", handler);
    return () => ipcRenderer.removeListener("domi:plaud-reader-availability", handler);
  },
  plaudWorkflowCompletion: (request) => ipcRenderer.invoke("domi:plaud-workflow-completion", request),
  preparePlaudContext: (request) => ipcRenderer.invoke("domi:plaud-context-prepare", request),
  savePlaudContext: (request) => ipcRenderer.invoke("domi:plaud-context-submit", request),
  savePlaudContextDraft: (request) => ipcRenderer.invoke("domi:plaud-context-draft", request),
  summarizePlaudContext: (request) => ipcRenderer.invoke("domi:plaud-context-recall", request),
  renamePlaud: (request) => ipcRenderer.invoke("domi:plaud-rename", request),
  deletePlaud: (request) => ipcRenderer.invoke("domi:plaud-delete", request),
  loadDomiEntityWorkspace: (request) => ipcRenderer.invoke("domi:entity-workspace", request),
  loadDomiEntityMaterials: (request) => ipcRenderer.invoke("domi:entity-materials", request),
  onCodexEvent: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("codex:event", handler);
    return () => ipcRenderer.removeListener("codex:event", handler);
  },
  onUpdateStatus: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("update:status", handler);
    return () => ipcRenderer.removeListener("update:status", handler);
  }
});
