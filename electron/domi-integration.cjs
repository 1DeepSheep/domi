const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { AsyncLocalStorage } = require("node:async_hooks");
const {
  ensureDocumentLibraryStructure,
  LOCAL_TODO_DOCUMENT_NAME
} = require("./document-library.cjs");
const { LocalDomiRepository, resolveHomePath } = require("./local-domi-repository.cjs");
const { runLocalDomiSync } = require("./local-domi-sync-runner.cjs");
const { LocalToFeishuMigration } = require("./local-to-feishu-migration.cjs");
const { FeishuMarkdownPublisher } = require("./feishu-markdown-publisher.cjs");
const { resolveBundledLarkRuntime } = require("./lark-runtime.cjs");
const { resolveMediaRuntime } = require("./media-runtime.cjs");
const { PlaudSessionBroker } = require("./plaud-browser-broker.cjs");
const { readPlaudWorkflowCompletion } = require("./plaud-workflow-completion.cjs");
const { PlaudContextService, runPlaudContextCommand } = require("./plaud-context.cjs");
const { RadarSourceService } = require("./radar-sources.cjs");
const localMirror = require("./local-mirror.cjs");
const { localTaskReceipt } = require("./task-receipt.cjs");
const { PodcastProgress } = require("./podcast-progress.cjs");
const { normalizeWebResource } = require("./resource-target.cjs");
const { TaskQueue } = require("./service-coordinator.cjs");
const { safeError: safePlaudWorkerError, plaudErrorDetails } = require("./plaud-worker.cjs");
const { PLAUD_RECOVERY_STAGES, plaudRecordReady, plaudStageProtected, plaudRecordingUnavailable, plaudRecoveryCandidate,
  readablePlaudTranscript, normalizePlaudSyncItem, summarizePlaudSync } = require("./plaud-sync-state.cjs");
const CANONICAL_PROJECT_TAXONOMY = require("../shared/investment-taxonomy.json");

const execFileAsync = promisify(execFile);
const CACHE_KEY = "snapshot-v1";
const WEEKLY_NEWS_CACHE_KEY = "weekly-news-v1";
const WEEKLY_NEWS_RADAR_CHECKPOINT_KEY = "weekly-news-radar-checkpoint-v1";
const RADAR_DOMAINS = Object.freeze([
  "AI", "半导体", "智能出行", "前沿科技", "具身智能&机器人", "消费", "生物医药"
]);
const LEGACY_RADAR_DOMAINS = Object.freeze(RADAR_DOMAINS.slice(0, 5));
const TASK_BOARD_CACHE_KEY_PREFIX = "task-board-v1";
const TASK_BOARD_MARKER = "domi-task-board-v1";
const TASK_DOCUMENT_TITLE = "1.待办事项";
const LEGACY_TASK_DOCUMENT_TITLES = ["1.Task"];
const MAX_TASK_WIKI_NODES = 5000;
const MAX_TASK_WIKI_LIST_CALLS = 500;
const MAX_TASK_WIKI_DEPTH = 8;
const TASK_BOARD_CATEGORIES = new Set([
  "key-milestone",
  "new-entry",
  "relationship-follow-up",
  "project-follow-up"
]);
const LEGACY_TASK_BOARD_CATEGORIES = new Map([
  ["relationship-milestone", "key-milestone"],
  ["new-project-meeting", "new-entry"],
  ["new-person-meeting", "new-entry"],
  ["person-update", "relationship-follow-up"],
  ["stale-relationship", "relationship-follow-up"],
  ["project-update", "project-follow-up"],
  ["stale-project", "project-follow-up"]
]);
const FEISHU_RECORD_PAGE_SIZE = 200;
const FEISHU_RECORD_MAX_PAGES = 25;
const FEISHU_READ_RETRY_DELAYS_MS = [350, 900, 1800];
// Feishu stays an external reference and publishing surface, but connecting it
// keeps the complete business-domain authorization used by existing workflows.
// Local SQLite + Markdown remains authoritative regardless of these grants.
const FEISHU_EXTERNAL_SERVICE_DOMAINS = Object.freeze([
  "base",
  "wiki",
  "docs",
  "drive",
  "im",
  "contact"
]);
const FEISHU_SETUP_BASE_NAME = "domi资料库";
const FEISHU_SETUP_WIKI_NAME = "domi文档库";
const FEISHU_SETUP_PROJECT_DOMAINS = Object.freeze(Object.keys(CANONICAL_PROJECT_TAXONOMY));
const FEISHU_SETUP_PROJECT_SUBDOMAINS = Object.freeze([
  ...new Set(Object.values(CANONICAL_PROJECT_TAXONOMY).flat())
]);
const FEISHU_SETUP_PROJECT_STATUSES = Object.freeze([
  "待交流",
  "已交流",
  "深度跟踪",
  "已投",
  "Miss",
  "放弃"
]);
const FEISHU_SETUP_RATINGS = Object.freeze(["S", "A", "B", "C"]);
const FEISHU_SETUP_TRACKED_INVESTORS = Object.freeze([
  "红杉",
  "高瓴",
  "IDG",
  "锦秋",
  "Monolith/励思资本",
  "五源",
  "蓝驰",
  "经纬"
]);
const FEISHU_SETUP_IMPORTANCE_LEVELS = Object.freeze([
  "P0-立即关注",
  "P1-重点关注",
  "P2-日常跟踪",
  "P3-仅归档"
]);
const FEISHU_SETUP_EVIDENCE_STATUSES = Object.freeze([
  "独立核实",
  "公司／机构口径",
  "可观察动作",
  "二手报道",
  "传闻／待核验"
]);
const FEISHU_SETUP_SUGGESTED_ACTIONS = Object.freeze([
  "立即关注",
  "继续跟踪",
  "进入深研",
  "加入候选池",
  "仅归档"
]);

function feishuSetupOptions(names) {
  const hues = ["Blue", "Wathet", "Turquoise", "Green", "Lime", "Yellow", "Orange", "Carmine", "Purple", "Gray"];
  return names.map((name, index) => ({
    name,
    hue: hues[index % hues.length],
    lightness: "Lighter"
  }));
}

function feishuSetupText(name, description = "") {
  return { type: "text", name, ...(description ? { description } : {}) };
}

function feishuSetupSelect(name, multiple, options = [], description = "") {
  return {
    type: "select",
    name,
    multiple,
    ...(options.length ? { options: feishuSetupOptions(options), requiredOptions: options } : {}),
    ...(description ? { description } : {})
  };
}

function feishuSetupDateTime(name, description = "") {
  return {
    type: "datetime",
    name,
    style: { format: "yyyy-MM-dd HH:mm" },
    ...(description ? { description } : {})
  };
}

function feishuSetupSystemTime(type, name, description = "") {
  return {
    type,
    name,
    style: { format: "yyyy-MM-dd HH:mm" },
    ...(description ? { description } : {})
  };
}

function feishuSetupFieldPayload(definition) {
  const { requiredOptions: _requiredOptions, ...payload } = definition;
  return payload;
}

const FEISHU_SETUP_TABLES = Object.freeze({
  project: Object.freeze({
    name: "项目库",
    primaryField: "公司名称",
    fields: Object.freeze([
      feishuSetupText("公司名称", "项目或公司规范名称。"),
      feishuSetupText("Notes", "项目核心摘要。"),
      feishuSetupSelect("领域", false, FEISHU_SETUP_PROJECT_DOMAINS),
      feishuSetupSelect("子领域", true, FEISHU_SETUP_PROJECT_SUBDOMAINS),
      feishuSetupSelect("进展状态", false, FEISHU_SETUP_PROJECT_STATUSES),
      feishuSetupSelect("项目评级", false, FEISHU_SETUP_RATINGS),
      feishuSetupSelect("城市", true),
      feishuSetupSystemTime("created_at", "入库时间", "系统自动记录首次入库时间，只读。"),
      feishuSetupDateTime("最后更新时间", "项目资料最近一次实质更新的时间。"),
      feishuSetupText("链接", "项目在 domi 文档库中的主文档链接。"),
      feishuSetupSelect("是否完成后续融资", false),
      feishuSetupText("历史融资", "按时间记录融资轮次、估值与股东出资情况。"),
      {
        type: "number",
        name: "最新估值",
        description: "最新已完成轮次投后估值，单位：亿美元。",
        style: { type: "plain", precision: 3, percentage: false, thousands_separator: true }
      },
      feishuSetupSelect("投资机构", true, FEISHU_SETUP_TRACKED_INVESTORS)
    ])
  }),
  people: Object.freeze({
    name: "人脉库",
    primaryField: "人名",
    fields: Object.freeze([
      feishuSetupText("人名", "人物规范姓名。"),
      feishuSetupSelect("类型", true),
      feishuSetupText("所属组织&身份"),
      feishuSetupSelect("进展状态", false),
      feishuSetupSelect("评级", false, FEISHU_SETUP_RATINGS),
      feishuSetupSystemTime("created_at", "入库时间", "系统自动记录首次入库时间，只读。"),
      feishuSetupDateTime("最后联系日期"),
      feishuSetupSelect("城市", true),
      feishuSetupText("交流文档", "与该人物相关的交流纪要链接，可保存多个。"),
      feishuSetupText("链接", "人物主档或最有信息量文档的链接。")
    ])
  }),
  radar: Object.freeze({
    name: "行业动态",
    primaryField: "新闻标题",
    fields: Object.freeze([
      feishuSetupText("新闻标题"),
      feishuSetupSelect("领域", true, FEISHU_SETUP_PROJECT_DOMAINS),
      feishuSetupSelect("子领域", true, FEISHU_SETUP_PROJECT_SUBDOMAINS),
      feishuSetupSelect("信息类型", true),
      feishuSetupDateTime("信息发布时间"),
      feishuSetupText("新闻核心内容"),
      feishuSetupText("投资含义"),
      feishuSetupText("原文链接"),
      feishuSetupText("来源名称"),
      feishuSetupText("涉及公司"),
      feishuSetupText("涉及机构"),
      {
        type: "number",
        name: "重要性评分",
        style: { type: "rating", icon: "number", min: 1, max: 10 }
      },
      feishuSetupSelect("重要性等级", false, FEISHU_SETUP_IMPORTANCE_LEVELS),
      {
        type: "number",
        name: "可信度",
        style: { type: "rating", icon: "number", min: 1, max: 10 }
      },
      feishuSetupSelect("证据状态", false, FEISHU_SETUP_EVIDENCE_STATUSES),
      { type: "checkbox", name: "是否值得关注" },
      feishuSetupSelect("建议动作", false, FEISHU_SETUP_SUGGESTED_ACTIONS),
      feishuSetupText("事件ID", "跨扫描批次稳定不变的事件业务键。"),
      feishuSetupText("扫描批次"),
      feishuSetupSystemTime("created_at", "收录时间", "系统自动记录首次收录时间，只读。"),
      feishuSetupSystemTime("updated_at", "最后更新时间", "系统自动记录最近更新时间，只读。")
    ])
  })
});
const PLAUD_FINAL_WORKFLOW_STAGES = new Set([
  "notes_non_project",
  "managed",
  "discussion_complete"
]);
const PLAUD_LIST_CACHE_KEY = "plaud:list:v1";
const WEEKLY_NEWS_FIELDS = [
  "新闻标题",
  "领域",
  "子领域",
  "信息类型",
  "信息发布时间",
  "新闻核心内容",
  "投资含义",
  "原文链接",
  "来源名称",
  "涉及公司",
  "涉及机构",
  "重要性评分",
  "可信度",
  "证据状态",
  "是否值得关注",
  "建议动作"
];
const SKIPPED_MATERIAL_DIRECTORIES = new Set([
  ".git",
  ".obsidian",
  "node_modules",
  "$RECYCLE.BIN"
]);
const MATERIAL_INDEX_TTL_MS = 60_000;
const MAX_ENTITY_MATERIAL_ENTRIES = 8_000;
const MAX_ENTITY_MATERIAL_RESULTS = 48;

function plaudBrowserLabel(browser) {
  return browser === "tabbit" ? "Tabbit" : "Google Chrome";
}

function plaudFailureStatus(error) {
  if (error?.apiStatus === -3901) return "authorization_pending";
  const codedStatus = {
    PLAUD_AUTH_REQUIRED: "auth_required", PLAUD_UNAUTHORIZED: "authorization_pending",
    PLAUD_AUTH_CONTEXT_MISMATCH: "authorization_pending",
    PLAUD_ACCESS_DENIED: "access_denied", PLAUD_RATE_LIMITED: "rate_limited",
    PLAUD_SESSION_PROBE_INCOMPLETE: "verification_pending", PLAUD_PROFILE_LOCKED: "profile_locked",
    PLAUD_BROWSER_UNAVAILABLE: "browser_unavailable", PLAUD_WORKER_EXITED: "browser_unavailable",
    PLAUD_NETWORK_TIMEOUT: "network_error", PLAUD_SERVICE_UNAVAILABLE: "service_unavailable",
    PLAUD_READ_TRANSIENT: "network_error",
    PLAUD_WORKFLOW_IN_USE: "workflow_in_use"
  }[error?.code];
  if (codedStatus) return codedStatus;
  const httpStatus = Number(error?.httpStatus || error?.status);
  if (httpStatus === 401) return "authorization_pending";
  if (httpStatus === 403) return "access_denied";
  if (httpStatus === 429) return "rate_limited";
  if (httpStatus >= 500 && httpStatus <= 599) return "service_unavailable";
  const message = error instanceof Error ? error.message : String(error || "");
  const normalized = message.toLocaleLowerCase("en-US");
  if (/plaud_auth_context_mismatch/.test(normalized)) return "authorization_pending";
  if (/plaud_workflow_in_use/.test(normalized)) return "workflow_in_use";
  if (/音频运行时|ffmpeg|ffprobe/.test(normalized)) return "runtime_unavailable";
  if (/singleton|profile.*(?:lock|use)|already in use|ebusy|process.*running|专用浏览器.*(?:另一个任务使用|被占用)/.test(normalized)) {
    return "profile_locked";
  }
  if (/plaud_rate_limited|(?:http|status)\s*429|too many requests|rate.?limit|请求过于频繁|服务暂时限流/.test(normalized)) {
    return "rate_limited";
  }
  if (/plaud_access_denied|(?:http|status)\s*403|暂时拒绝本次访问/.test(normalized)) {
    return "access_denied";
  }
  if (/plaud_auth_required|account sign-in is required|登录已失效/.test(normalized)) {
    return "auth_required";
  }
  if (/plaud_unauthorized|(?:http|status)\s*401|unauthori|授权未完成自动续期/.test(normalized)) {
    return "authorization_pending";
  }
  if (/plaud_session_probe_incomplete|authorization request was not observed|会话验证未完成|登录数据仍在/.test(normalized)) {
    return "verification_pending";
  }
  if (/plaud_worker_exited|econnrefused|devtools|connectovercdp|browser.*(?:closed|launch)|executable|找不到.*浏览器|专用浏览器.*(?:本机连接|未能建立|启动)|not attached to an active page|target page, context or browser has been closed|execution context was destroyed|protocol error.*(?:page|target)|后台页面.*中断|后台会话.*(?:已结束|已关闭|已停止)/.test(normalized)) {
    return "browser_unavailable";
  }
  if (/plaud_network_timeout|enotfound|enetunreach|econnreset|econnaborted|network|fetch failed|failed to fetch|etimedout|timed?\s*out|timeout|超时|网络|err_(?:connection_(?:closed|reset|refused|aborted)|network_changed|timed_out|name_not_resolved)|socket hang up/.test(normalized)) {
    return "network_error";
  }
  if (/(?:http|status)\s*5\d\d|service unavailable|bad gateway|gateway timeout|服务暂时不可用/.test(normalized)) {
    return "service_unavailable";
  }
  if (/selector|unexpected response|parse|json|页面结构/.test(normalized)) return "service_changed";
  return "unknown";
}

function isRetryablePlaudReadFailure(error) {
  // The vendor already attempted one verified credential refresh. Reopening
  // the browser cannot resolve an incompatible API authentication context.
  if (plaudErrorDetails(error).code === "PLAUD_AUTH_CONTEXT_MISMATCH" || error?.apiStatus === -3901) return false;
  return new Set([
    "verification_pending",
    "authorization_pending",
    "profile_locked",
    "browser_unavailable",
    "network_error",
    "rate_limited",
    "service_unavailable"
  ]).has(plaudFailureStatus(error));
}

const PLAUD_SYNC_PREFLIGHT_RECOVERY_STATUSES = new Set([
  "verification_pending",
  "authorization_pending",
  "browser_unavailable",
  "network_error",
  "service_unavailable"
]);

function safePlaudSyncError(error) {
  const message = error instanceof Error ? error.message : String(error || "");
  if (/Get file detail failed: HTTP 200; API status -1800311$/.test(message)) return "当前 PLAUD 工作区找不到这条录音。";
  if (/Generate file failed: HTTP 200; API status -1800907$/.test(message)) return "上次转写请求使用了旧接口。点击同步可重新检查这条录音。";
  if (/Transcript not found|transcript.*not ready|PLAUD_TRANSCRIPT_PENDING/i.test(message)) {
    return "PLAUD 文字稿尚未就绪，已保留任务，稍后继续检查。";
  }
  return safePlaudWorkerError(error).replace(/domi 未修改任何录音/g, "已保留既有任务和成果");
}

function classifyPlaudConnectionFailure(error, browser) {
  const status = plaudFailureStatus(error);
  const details = plaudErrorDetails(error);
  const retryAfterMs = status === "rate_limited" ? Math.max(30_000, details.retryAfterMs || 0)
    : status === "profile_locked" ? Math.max(5_000, details.retryAfterMs || 0) : details.retryAfterMs;
  let guidance = `PLAUD 最近录音读取未完成（${details.code}）。本轮未获得新的录音列表；可在“系统诊断”查看读取阶段和错误码。`;
  if (status === "workflow_in_use") {
    guidance = "PLAUD 正由录音任务使用，任务结束后将自动恢复最近录音。";
  } else if (status === "runtime_unavailable") {
    guidance = "domi 内置音频运行时不完整，请重新安装最新版 domi。";
  } else if (status === "profile_locked") {
    guidance = "PLAUD 专用浏览器正被其他任务或另一个 domi 实例占用；请等待当前操作完成，如有重复实例请关闭后重试。";
  } else if (status === "verification_pending") {
    guidance = "PLAUD 登录数据仍在，但本轮未及时完成会话验证；请重新检测以重建后台会话，无需重新登录。";
  } else if (details.code === "PLAUD_AUTH_CONTEXT_MISMATCH" || details.apiStatus === -3901) {
    guidance = "PLAUD 录音接口的会话验证未完成，本轮读取已停止。请检查插件更新或查看系统诊断，无需反复重新登录。";
  } else if (status === "authorization_pending") {
    guidance = "PLAUD 本轮授权未完成自动续期；请重试。只有确认进入登录页时，domi 才会要求重新登录。";
  } else if (status === "access_denied") {
    guidance = "PLAUD 暂时拒绝本次访问；请稍后重试。domi 不会把 403 直接解释为登录失效。";
  } else if (status === "auth_required") {
    guidance = `请点击“登录并验证”，在 domi 专用 ${plaudBrowserLabel(browser)} 窗口中登录自己的 PLAUD 账号。`;
  } else if (status === "browser_unavailable") {
    guidance = `${plaudBrowserLabel(browser)} 后台页面本轮意外中断；domi 已关闭故障进程，重新检测时会自动建立新会话，无需重新登录。`;
  } else if (status === "network_error") {
    guidance = "网络暂时不可用或 PLAUD 服务响应超时；domi 未修改任何录音，请确认网络后重试。";
  } else if (status === "rate_limited") {
    guidance = "PLAUD 服务暂时限流；domi 未修改任何录音，请稍后重新检测，无需重新登录。";
  } else if (status === "service_unavailable") {
    guidance = "PLAUD 服务暂时不可用；domi 未修改任何录音，请稍后重新检测。";
  } else if (status === "service_changed") {
    guidance = "PLAUD 页面或接口可能已更新，请使用 Codex 连接助手诊断并检查插件更新。";
  }
  return {
    ok: false,
    connected: false,
    browser,
    browserLabel: plaudBrowserLabel(browser),
    status,
    errorCode: details.code,
    retryable: isRetryablePlaudReadFailure(error),
    ...(details.httpStatus !== undefined ? { httpStatus: details.httpStatus } : {}),
    ...(details.apiStatus !== undefined ? { apiStatus: details.apiStatus } : {}),
    ...(details.stage ? { errorStage: details.stage } : {}),
    ...(details.networkErrorCode ? { networkErrorCode: details.networkErrorCode } : {}),
    ...(details.sessionProbe ? { sessionProbe: details.sessionProbe } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs, retryAt: Date.now() + retryAfterMs } : {}),
    checkedAt: Date.now(),
    error: guidance
  };
}

function normalizedMaterialText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLocaleLowerCase("zh-CN")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function entitySearchKeys(name) {
  const raw = String(name || "").trim();
  const base = raw.split(/[（(\/，,&]/)[0].trim();
  const stripped = base.replace(/(?:科技|技术)?(?:股份)?(?:有限(?:责任)?)?公司$|集团$/g, "");
  return [...new Set([raw, base, stripped].map(normalizedMaterialText))]
    .filter((item) => item.length >= 2)
    .sort((left, right) => right.length - left.length);
}

function materialKind(filePath) {
  const extension = path.extname(filePath).toLocaleLowerCase("en-US");
  if (extension === ".pdf") return "PDF";
  if ([".md", ".markdown"].includes(extension)) return "Markdown";
  if ([".xlsx", ".xls", ".csv"].includes(extension)) return "表格";
  if ([".docx", ".doc", ".rtf"].includes(extension)) return "文档";
  if ([".pptx", ".ppt", ".key"].includes(extension)) return "演示文稿";
  if ([".m4a", ".mp3", ".wav", ".aac"].includes(extension)) return "录音";
  if ([".png", ".jpg", ".jpeg", ".webp", ".heic"].includes(extension)) return "图片";
  return extension ? extension.slice(1).toUpperCase() : "文件";
}

function textValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string" || typeof item === "number") return String(item);
        return item?.text || item?.name || "";
      })
      .filter(Boolean)
      .join("");
  }
  return value.text || value.name || "";
}

function interactionDocumentsValue(value) {
  const documents = [];
  const append = (title, link) => {
    const normalizedLink = String(link || "").trim();
    if (!/^(?:https?|file):\/\//i.test(normalizedLink)) return;
    documents.push({
      title: String(title || "交流纪要").trim() || "交流纪要",
      link: normalizedLink,
      kind: "交流纪要",
      updatedAt: 0
    });
  };
  const visit = (item) => {
    if (!item) return;
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (typeof item === "object") {
      const link = item.link || item.url || item.href;
      if (link) append(item.text || item.name || item.title, link);
      else Object.values(item).forEach(visit);
      return;
    }
    const text = String(item);
    for (const line of text.split(/[\r\n;；]+/).map((entry) => entry.trim()).filter(Boolean)) {
      const url = line.match(/(?:https?|file):\/\/[^\s<>]+/i)?.[0] || "";
      if (!url) continue;
      append(line.replace(url, "").replace(/[<>《》【】()[\]：:：-]+$/g, "").trim(), url);
    }
  };
  visit(value);
  const seen = new Set();
  return documents.filter((document) => {
    if (seen.has(document.link)) return false;
    seen.add(document.link);
    return true;
  });
}

function boundedTaskText(value, limit = 800) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
}

function taskIsoTime(value, fallback = null) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function decodeTaskXml(value) {
  return String(value || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function encodeTaskXml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function taskXmlAttributes(value) {
  const attributes = {};
  for (const match of String(value || "").matchAll(/([A-Za-z0-9_-]+)\s*=\s*(["'])(.*?)\2/gs)) {
    attributes[match[1]] = decodeTaskXml(match[3]);
  }
  return attributes;
}

function taskDocumentStrings(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) value.forEach((item) => taskDocumentStrings(item, output));
  else if (value && typeof value === "object") {
    Object.values(value).forEach((item) => taskDocumentStrings(item, output));
  }
  return output;
}

function normalizeTaskBoardItem(value = {}, now = new Date().toISOString()) {
  const statuses = new Set(["open", "in_progress", "done", "ignored"]);
  const priorities = new Set(["P1", "P2", "P3"]);
  const sourceKinds = new Set(["project", "person", "news", "manual"]);
  const actionKinds = new Set(["schedule", "research", "contact", "review", "custom"]);
  const id = boundedTaskText(value.id, 120);
  const title = boundedTaskText(value.title, 160);
  if (!id || !title) return null;
  const status = statuses.has(value.status) ? value.status : "open";
  const sourceKind = sourceKinds.has(value.source?.kind) ? value.source.kind : "manual";
  const dueAt = taskIsoTime(value.dueAt);
  const legacyCategory = LEGACY_TASK_BOARD_CATEGORIES.get(value.category);
  const category = TASK_BOARD_CATEGORIES.has(value.category)
    ? value.category
    : legacyCategory
      || (dueAt
        ? "key-milestone"
        : sourceKind === "person"
          ? "relationship-follow-up"
          : "project-follow-up");
  const item = {
    id,
    title,
    summary: boundedTaskText(value.summary, 500),
    reason: boundedTaskText(value.reason, 800),
    priority: priorities.has(value.priority) ? value.priority : "P3",
    category,
    status,
    signalKey: boundedTaskText(value.signalKey, 160),
    purposeKey: boundedTaskText(value.purposeKey, 160),
    source: {
      kind: sourceKind,
      recordId: boundedTaskText(value.source?.recordId, 160),
      displayName: boundedTaskText(value.source?.displayName, 160)
    },
    dueAt,
    suggestedAction: {
      kind: actionKinds.has(value.suggestedAction?.kind) ? value.suggestedAction.kind : "custom",
      label: boundedTaskText(value.suggestedAction?.label, 80) || "执行",
      prompt: String(value.suggestedAction?.prompt || "").trim().slice(0, 4000)
    },
    createdAt: taskIsoTime(value.createdAt, now),
    updatedAt: taskIsoTime(value.updatedAt, now)
  };
  if (status === "ignored") item.ignoredAt = taskIsoTime(value.ignoredAt, item.updatedAt);
  if (status === "done") item.completedAt = taskIsoTime(value.completedAt, item.updatedAt);
  return item;
}

function normalizeTaskLedger(value = {}, now = new Date().toISOString()) {
  const seen = new Set();
  return {
    schemaVersion: 1,
    updatedAt: taskIsoTime(value.updatedAt, now),
    tasks: (Array.isArray(value.tasks) ? value.tasks : [])
      .map((task) => normalizeTaskBoardItem(task, now))
      .filter((task) => task && !seen.has(task.id) && seen.add(task.id))
  };
}

function parseTaskLedger(value) {
  for (const candidate of taskDocumentStrings(value)) {
    if (!candidate.includes(TASK_BOARD_MARKER)) continue;
    for (const match of candidate.matchAll(/<pre\b([^>]*)>\s*<code>([\s\S]*?)<\/code>\s*<\/pre>/gi)) {
      const attributes = taskXmlAttributes(match[1]);
      if (String(attributes.caption || "").trim() !== TASK_BOARD_MARKER) continue;
      const blockId = boundedTaskText(attributes.id || attributes["block-id"], 200);
      try {
        const renderedCode = match[2].replace(/<br\s*\/?>/gi, "\n");
        return {
          found: true,
          blockId,
          ledger: normalizeTaskLedger(JSON.parse(decodeTaskXml(renderedCode)))
        };
      } catch (error) {
        return {
          found: false,
          blockId,
          ledger: normalizeTaskLedger(),
          error: `${TASK_DOCUMENT_TITLE} 数据块无法解析：${error.message}`
        };
      }
    }
  }
  return { found: false, blockId: "", ledger: normalizeTaskLedger() };
}

function renderTaskLedger(value) {
  const ledger = normalizeTaskLedger(value);
  return `<pre lang="json" caption="${TASK_BOARD_MARKER}"><code>${encodeTaskXml(JSON.stringify(ledger, null, 2))}</code></pre>`;
}

function replaceTaskLedgerDocumentContent(content, ledger) {
  let replaced = false;
  const next = String(content || "").replace(
    /<pre\b([^>]*)>\s*<code>[\s\S]*?<\/code>\s*<\/pre>/gi,
    (block, attributesText) => {
      if (replaced || taskXmlAttributes(attributesText).caption !== TASK_BOARD_MARKER) return block;
      replaced = true;
      return renderTaskLedger(ledger);
    }
  );
  if (!replaced) {
    throw new Error(`${LOCAL_TODO_DOCUMENT_NAME} 缺少 ${TASK_BOARD_MARKER} 数据块，无法安全更新。`);
  }
  return next;
}

function taskBoardCacheKey(document) {
  const fingerprint = crypto
    .createHash("sha256")
    .update(String(document || "").trim())
    .digest("hex")
    .slice(0, 20);
  return `${TASK_BOARD_CACHE_KEY_PREFIX}:${fingerprint}`;
}

function larkResponseData(response) {
  const first = response?.data ?? response ?? {};
  return first?.data ?? first;
}

function larkResponseItems(response) {
  const data = larkResponseData(response);
  if (Array.isArray(data)) return data;
  return data?.nodes || data?.items || data?.records || [];
}

function normalizedFeishuSetupName(value) {
  return String(value || "").normalize("NFKC").trim();
}

function nestedFeishuSetupObjects(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) {
    return value.flatMap((item) => nestedFeishuSetupObjects(item, seen));
  }
  return [value, ...Object.values(value).flatMap((item) => nestedFeishuSetupObjects(item, seen))];
}

function feishuSetupToken(value, keys) {
  for (const key of keys) {
    const token = String(value?.[key] || "").trim();
    if (token) return token;
  }
  return "";
}

function exactFeishuSetupResources(response, exactName, options = {}) {
  const nameKeys = options.nameKeys || ["name", "title"];
  const tokenKeys = options.tokenKeys || ["base_token", "app_token", "token"];
  const expected = normalizedFeishuSetupName(exactName);
  const unique = new Map();
  for (const item of nestedFeishuSetupObjects(larkResponseData(response))) {
    const name = nameKeys
      .map((key) => normalizedFeishuSetupName(item?.[key]))
      .find(Boolean) || "";
    if (name !== expected) continue;
    const token = feishuSetupToken(item, tokenKeys);
    if (!token) continue;
    unique.set(token, { name, token, raw: item });
  }
  return [...unique.values()];
}

function feishuSetupCreatedToken(response, tokenKeys) {
  for (const item of nestedFeishuSetupObjects(larkResponseData(response))) {
    const token = feishuSetupToken(item, tokenKeys);
    if (token) return token;
  }
  return "";
}

function feishuSetupFieldName(field) {
  return String(field?.field_name || field?.fieldName || field?.name || "").trim();
}

function feishuSetupFieldType(field) {
  const raw = String(field?.ui_type || field?.type_name || field?.field_type || field?.type || "")
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/[\s_-]+/g, "");
  const numericType = Number(field?.type);
  if (numericType === 1) return "text";
  if (numericType === 2) return "number";
  if (numericType === 3) return "select";
  if (numericType === 4) return "multiselect";
  if (numericType === 5) return "datetime";
  if (numericType === 7) return "checkbox";
  if (numericType === 1001) return "createdat";
  if (numericType === 1002) return "updatedat";
  if (["text", "singletext", "multilinetext", "url", "phone", "email"].includes(raw)) return "text";
  if (["number", "rating", "currency", "progress"].includes(raw)) return "number";
  if (["singleselect", "select"].includes(raw)) {
    const multiple = field?.multiple ?? field?.property?.multiple;
    if (multiple === true) return "multiselect";
    return "select";
  }
  if (["multiselect", "multipleselect"].includes(raw)) return "multiselect";
  if (["datetime", "date", "dateandtime"].includes(raw)) return "datetime";
  if (["checkbox", "check"].includes(raw)) return "checkbox";
  if (["createdat", "createdtime"].includes(raw)) return "createdat";
  if (["updatedat", "modifiedtime", "lastupdatedtime"].includes(raw)) return "updatedat";
  return raw;
}

function feishuSetupExpectedFieldType(definition) {
  if (definition.type === "select") return definition.multiple ? "multiselect" : "select";
  return String(definition.type || "").replace(/_/g, "");
}

function feishuSetupFieldOptions(field) {
  const options = field?.property?.options
    || field?.property?.multiple?.options
    || field?.options
    || [];
  return Array.isArray(options)
    ? options.map((option) => normalizedFeishuSetupName(
        option?.name || option?.text || option?.value || option
      )).filter(Boolean)
    : [];
}

function feishuSetupFieldItems(response) {
  const data = larkResponseData(response);
  if (Array.isArray(data)) return data;
  return data?.items || data?.fields || [];
}

function inspectFeishuSetupSchema(table, fields) {
  const byName = new Map();
  for (const field of fields) {
    const name = feishuSetupFieldName(field);
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(field);
  }
  const missing = [];
  for (const definition of table.fields) {
    const matches = byName.get(definition.name) || [];
    if (matches.length > 1) {
      return { ok: false, fieldName: definition.name, reason: "duplicate" };
    }
    if (!matches.length) {
      missing.push(definition);
      continue;
    }
    const actualType = feishuSetupFieldType(matches[0]);
    const expectedType = feishuSetupExpectedFieldType(definition);
    if (actualType !== expectedType) {
      return {
        ok: false,
        fieldName: definition.name,
        reason: "type",
        actualType,
        expectedType
      };
    }
    const requiredOptions = definition.requiredOptions || [];
    if (requiredOptions.length) {
      const existingOptions = new Set(feishuSetupFieldOptions(matches[0]));
      const missingOptions = requiredOptions.filter((name) =>
        !existingOptions.has(normalizedFeishuSetupName(name))
      );
      if (missingOptions.length) {
        return {
          ok: false,
          fieldName: definition.name,
          reason: "options",
          missingOptions
        };
      }
    }
  }
  return { ok: true, missing };
}

function missingFeishuSetupLookup(error) {
  return /(?:not found|no (?:exact )?match|zero candidates?|0 candidates?|未找到|无匹配|没有找到)/i.test(
    error instanceof Error ? error.message : String(error)
  );
}

function ambiguousFeishuSetupLookup(error) {
  return /(?:ambiguous|multiple|more than one|several candidates?|多个同名|多条匹配|需要消歧义)/i.test(
    error instanceof Error ? error.message : String(error)
  );
}

function feishuSetupPublicError(error) {
  const code = String(error?.code || "");
  if (code === "FEISHU_SETUP_AMBIGUOUS_BASE") {
    return `找到多个同名“${FEISHU_SETUP_BASE_NAME}”，为了避免写错资料库，domi 没有自动选择。请先在飞书中重命名后重试。`;
  }
  if (code === "FEISHU_SETUP_AMBIGUOUS_WIKI") {
    return `找到多个同名“${FEISHU_SETUP_WIKI_NAME}”，为了避免写错文档库，domi 没有自动选择。请先在飞书中重命名后重试。`;
  }
  if (code === "FEISHU_SETUP_AMBIGUOUS_TABLE") {
    return `“${String(error?.resourceName || "资料表")}”存在多个同名表，domi 没有自动猜测。请先在飞书中重命名后重试。`;
  }
  if (code === "FEISHU_SETUP_SCHEMA_CONFLICT") {
    const tableName = String(error?.resourceName || "资料表");
    const fieldName = String(error?.fieldName || "字段");
    const detail = error?.reason === "duplicate"
      ? "存在多个同名字段"
      : error?.reason === "options"
        ? "缺少 domi 必需的选项"
        : "字段类型与 domi 不兼容";
    return `“${tableName}”的“${fieldName}”${detail}。为了避免破坏已有数据，domi 没有修改该表；请先在飞书中修正该字段，或在“高级设置”中选择另一张表。`;
  }
  if (code === "FEISHU_SETUP_SCHEMA_VERIFY_FAILED") {
    return `“${String(error?.resourceName || "资料表")}”的字段创建后回读验证未通过。domi 已停止继续写入，请检查飞书权限和表结构后重试。`;
  }
  if (code === "FEISHU_SETUP_AUTH_REQUIRED") {
    return "飞书用户授权尚未完成，请先点击“连接飞书”并完成授权。";
  }
  return "自动配置飞书资料库未完成。已有连接不会被覆盖，请重试；若持续失败，可在“高级设置”中选择已有资料库。";
}

function taskWikiNodeToken(node) {
  return String(node?.node_token || node?.nodeToken || node?.token || "");
}

function taskWikiDocumentToken(node) {
  const value = node?.node || node;
  return String(
    value?.obj_token
    || value?.objToken
    || value?.document_id
    || value?.documentId
    || ""
  );
}

function taskWikiNodeTitle(node) {
  return textValue(node?.title || node?.name)
    .normalize("NFKC")
    .trim();
}

function taskDocumentTitleKey(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/\s+/g, "");
}

function isTaskDocumentTitle(value) {
  const key = taskDocumentTitleKey(value);
  return [TASK_DOCUMENT_TITLE, ...LEGACY_TASK_DOCUMENT_TITLES]
    .some((title) => taskDocumentTitleKey(title) === key);
}

function isLegacyTaskDocumentTitle(value) {
  const key = taskDocumentTitleKey(value);
  return LEGACY_TASK_DOCUMENT_TITLES
    .some((title) => taskDocumentTitleKey(title) === key);
}

function taskSearchResultTitle(result) {
  return decodeTaskXml(result?.title_highlighted || result?.titleHighlighted || result?.title || "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function taskSearchResultLocator(result) {
  const rawToken = String(
    result?.result_meta?.token
    || result?.resultMeta?.token
    || result?.node_token
    || result?.nodeToken
    || ""
  );
  const resourceUrl = String(
    result?.result_meta?.url
    || result?.resultMeta?.url
    || result?.url
    || ""
  );
  const entityType = String(
    result?.entity_type
    || result?.entityType
    || result?.result_meta?.type
    || result?.resultMeta?.type
    || ""
  ).toLocaleLowerCase("en-US");
  const docTypes = stringList(
    result?.result_meta?.doc_types
    || result?.resultMeta?.docTypes
  ).map((value) => value.toLocaleLowerCase("en-US"));
  const supportedObjTypes = new Set(["doc", "docx", "sheet", "bitable", "mindnote", "slides", "file"]);
  const objType = supportedObjTypes.has(entityType)
    ? entityType
    : docTypes.find((value) => supportedObjTypes.has(value)) || "";
  const wikiUrl = entityType === "wiki" && /\/wiki\//i.test(resourceUrl)
    ? resourceUrl
    : "";
  return {
    token: wikiUrl || rawToken,
    objType: wikiUrl || rawToken.startsWith("wik") ? "" : objType
  };
}

function stringList(value) {
  if (!value) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.map(textValue).filter(Boolean);
}

function weeklyNewsContentSignature(items = []) {
  return [...items]
    .sort((left, right) => String(left.recordId || "").localeCompare(String(right.recordId || "")))
    .map((item) => [
      item.recordId,
      item.title,
      item.publishedAt,
      item.summary,
      item.investmentMeaning,
      item.url,
      item.source,
      item.companies,
      item.institutions,
      item.importance,
      item.confidence,
      item.evidenceStatus,
      item.action,
      ...(item.domains || []),
      ...(item.subdomains || []),
      ...(item.types || [])
    ].map((value) => String(value ?? "")).join("\u001f"))
    .join("\u001e");
}

function weeklyNewsHasSubstantiveChange(previousItems = [], items = []) {
  const previousSignatures = new Map(
    previousItems.map((item) => [String(item.recordId || ""), weeklyNewsContentSignature([item])])
  );
  return items.some((item) => {
    const recordId = String(item.recordId || "");
    return !previousSignatures.has(recordId)
      || previousSignatures.get(recordId) !== weeklyNewsContentSignature([item]);
  });
}

function resolveWeeklyNewsTimestamps(cachedPage, items, checkedAt = Date.now()) {
  const previousItems = cachedPage?.items || [];
  const changed = weeklyNewsHasSubstantiveChange(previousItems, items);
  const legacyContentTime = previousItems.reduce(
    (latest, item) => Math.max(latest, Number(item.publishedAt) || 0),
    0
  );
  const previousContentUpdatedAt = Number(
    cachedPage?.contentUpdatedAt
      || (cachedPage?.checkedAt ? cachedPage?.syncedAt : legacyContentTime)
      || cachedPage?.syncedAt
      || cachedPage?.cachedAt
      || 0
  );
  const contentUpdatedAt = !cachedPage || changed
    ? checkedAt
    : previousContentUpdatedAt || checkedAt;
  return { checkedAt, contentUpdatedAt, changed };
}

function timestampValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizedEpochMs(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric < 1e12 ? numeric * 1000 : numeric;
}

function comparePlaudItems(left, right) {
  const leftTime = normalizedEpochMs(left?.createdAt) || normalizedEpochMs(left?.editedAt);
  const rightTime = normalizedEpochMs(right?.createdAt) || normalizedEpochMs(right?.editedAt);
  return rightTime - leftTime
    || String(left?.fileName || "").localeCompare(String(right?.fileName || ""), "zh-CN");
}

function versionParts(version) {
  return String(version || "0").match(/\d+/g)?.map(Number) || [0];
}

function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) - (b[index] || 0);
  }
  return 0;
}

function commandErrorMessage(error, binary, options = {}) {
  const label = options.label || path.basename(binary) || "domi 命令";
  if (error?.killed || error?.code === "ETIMEDOUT") {
    return `${label}执行超时（${Math.round((options.timeout || 60000) / 1000)} 秒）。`;
  }

  const clean = (value) => String(value || "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[远程接口]")
    .trim();
  const rawDetail = clean(error?.stderr) || clean(error?.stdout);
  if (/Cannot find module ['"]playwright['"]/i.test(rawDetail)) {
    return `${label}缺少浏览器运行组件。请重启 domi；如果仍然失败，请重新安装最新版 domi。`;
  }
  if (/(?:\/usr\/bin\/)?env:\s*node:.*No such file|\/usr\/bin\/env\b.*\bnode\b.*No such file/i.test(rawDetail)) {
    return `${label}使用了需要系统 Node.js 的旧版启动器。请更新 domi 后重试；客户端会自动使用飞书 CLI 自带的运行时。`;
  }
  let detail = rawDetail;
  if (rawDetail) {
    try {
      const parsed = JSON.parse(rawDetail);
      detail = parsed?.error?.message || parsed?.error || parsed?.message || parsed?.msg || rawDetail;
    } catch {
      // Keep the original stderr when the command does not return JSON.
    }
  }
  const code = error?.code && error.code !== 1 ? `（${error.code}）` : "";
  return `${label}执行失败${code}：${String(detail || "未返回错误详情").slice(0, 800)}`;
}

function isRetryableFeishuReadError(error) {
  const detail = [
    error?.code,
    error?.message,
    error?.stderr,
    error?.stdout
  ].filter(Boolean).join(" ");
  if (/need_user_authorization|unauthori[sz]ed|forbidden|invalid[_\s-]*token|access[_\s-]*token/i.test(detail)) {
    return false;
  }
  return /\b(?:EOF|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ENOTFOUND)\b|unexpected end of (?:json|input)|unterminated json|socket hang up|network(?: is)? unreachable|timed?\s*out|执行超时|temporar(?:y|ily)|too many requests|\b429\b|\b50[234]\b/i.test(detail);
}

function isLarkCliNotConfiguredError(error) {
  const detail = [
    error?.code,
    error?.message,
    error?.stderr,
    error?.stdout
  ].filter(Boolean).join(" ");
  return /\bnot[_\s-]*configured\b|\bconfig\s+init\b/i.test(detail);
}

function larkCliNotConfiguredMessage() {
  return "这台 Mac 尚未完成首次飞书连接。点击“连接飞书”后，domi 会在浏览器初始化专属飞书应用；应用凭据只保存在 macOS 钥匙串，不会写入安装包、GitHub 或诊断报告。Base Token、Table ID 和 Wiki Space ID 均不需要手工填写。";
}

function feishuConfigurationVerificationUrl(value) {
  const text = String(value || "");
  const match = text.match(/https:\/\/[^\s\u001b"'<>\\]+/i);
  return match ? match[0] : "";
}

function describeFeishuSyncError(error, { hasCache = false } = {}) {
  const detail = String(error?.message || error || "").trim();
  const cacheNote = hasCache ? "已继续使用上次同步的数据。" : "请稍后重新同步。";
  if (/need_user_authorization|unauthori[sz]ed|forbidden|invalid[_\s-]*token|access[_\s-]*token/i.test(detail)) {
    return `飞书授权已失效，请在“资料连接”中重新授权。${hasCache ? "当前仍显示上次同步的数据。" : ""}`;
  }
  if (isRetryableFeishuReadError(error)) {
    return `飞书连接暂时不稳定，自动重试后仍未恢复。${cacheNote}`;
  }
  const safeDetail = detail
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[远程接口]")
    .replace(/\/open-apis\/[^\s"'<>]+/gi, "[飞书接口]")
    .replace(/[。.!！]+$/u, "")
    .slice(0, 180);
  return `飞书数据同步暂时失败${safeDetail ? `：${safeDetail}` : ""}。${cacheNote}`;
}

function resolvePlaywrightNodeModules() {
  try {
    return path.dirname(path.dirname(require.resolve("playwright/package.json")));
  } catch {
    const codexRuntime = path.join(
      os.homedir(),
      ".cache",
      "codex-runtimes",
      "codex-primary-runtime",
      "dependencies",
      "node",
      "node_modules"
    );
    return fs.existsSync(path.join(codexRuntime, "playwright")) ? codexRuntime : "";
  }
}

function executableFromPath(command, environmentPath = process.env.PATH) {
  for (const directory of String(environmentPath || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching the remaining PATH entries.
    }
  }
  return "";
}

function resolveLarkCliExecutable(candidate) {
  const requested = String(candidate || "").trim();
  if (!requested) return "";
  const located = path.isAbsolute(requested)
    ? requested
    : executableFromPath(requested);
  if (!located || !fs.existsSync(located)) return "";

  let resolved = located;
  try {
    resolved = fs.realpathSync(located);
  } catch {
    // Keep the located path when the filesystem cannot canonicalize it.
  }

  // The npm launcher is a `#!/usr/bin/env node` script. Finder-launched apps
  // do not inherit the user's terminal PATH, but the package also ships a
  // self-contained native CLI next to that launcher. Prefer it so Feishu
  // synchronization never depends on a separately discoverable Node binary.
  if (path.basename(resolved) === "run.js") {
    const nativeExecutable = path.resolve(
      path.dirname(resolved),
      "..",
      "bin",
      `lark-cli${process.platform === "win32" ? ".exe" : ""}`
    );
    try {
      fs.accessSync(nativeExecutable, fs.constants.X_OK);
      return nativeExecutable;
    } catch {
      // Fall back to the launcher; commandErrorMessage provides a clear
      // recovery message if that legacy installation still needs Node.
    }
  }
  return resolved;
}

class DomiIntegration {
  constructor({
    stateStore,
    plaudOutputDir,
    plaudStateDir,
    configProvider,
    domiConfigPath,
    playwrightNodeModules,
    mediaRuntime,
    plaudBroker,
    podcastCacheDir,
    radarSourceService,
    localSyncRunner,
    execFileFactory,
    sleep,
    onPlaudReaderAvailability,
    onPlaudDiagnostic
  }) {
    this.stateStore = stateStore;
    this.configProvider = configProvider || (() => ({}));
    this.sleep = sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.execFileFactory = execFileFactory || execFile;
    this.larkCli = this.resolveLarkCli();
    this.materialIndexCache = new Map();
    this.databaseMaterializationQueues = new Map();
    this.localSyncPromises = new Map();
    this.localSyncRunner = localSyncRunner || runLocalDomiSync;
    this.larkCommandQueue = new TaskQueue(2);
    this.larkStatusCache = {
      value: null,
      expiresAt: 0,
      inFlight: null
    };
    this.feishuAppConfiguration = null;
    this.feishuSetupProvisionPromise = null;
    this.intakeFieldsReadyKey = "";
    this.intakeFieldsPromise = null;
    this.intakeFieldsPromiseKey = "";
    this.plaudCommandQueue = new TaskQueue(1);
    this.plaudRemoteHealth = null;
    this.plaudReadCooldowns = new Map();
    this.plaudChildProcesses = new Set();
    this.podcastProcessPromises = new Map();
    this.plaudShuttingDown = false;
    this.plaudSyncPromise = null;
    this.plaudSyncResumeOnly = false;
    this.plaudWorkflowOwners = new Set();
    this.plaudWorkflowWaiters = new Map();
    this.plaudActiveWorkflowOwner = "";
    this.plaudWorkflowHandoffPromise = null;
    this.plaudDrainContext = new AsyncLocalStorage();
    this.plaudReaderGeneration = 0;
    this.onPlaudReaderAvailability = onPlaudReaderAvailability || (() => {});
    this.plaudVerifiedSnapshot = null;
    this.plaudContextSeenRecords = { scope: "", items: new Map() };
    this.plaudContextService = null;
    this.plaudContextDownloads = new Map();
    this.plaudAccountEpochs = new Map();
    this.plaudConfigFingerprint = "";
    this.plaudConfigGeneration = 0;
    this.plaudRecoveryEpoch = crypto.randomUUID();
    this.taskDocumentSources = new Map();
    this.plaudOutputDir = path.resolve(plaudOutputDir || path.join(os.homedir(), "Documents", "domi", "work", "domi", "plaud"));
    this.plaudStateFile = path.join(
      path.resolve(plaudStateDir || process.env.DOMI_PLAUD_STATE_DIR || path.join(os.homedir(), ".domi")),
      "plaud-workflow.json"
    );
    this.plaudWorker = path.join(__dirname, "plaud-worker.cjs");
    this.domiConfigPath = String(domiConfigPath || process.env.DOMI_CONFIG_PATH || "").trim();
    this.playwrightNodeModules = playwrightNodeModules || resolvePlaywrightNodeModules();
    this.mediaRuntime = mediaRuntime || resolveMediaRuntime();
    this.radarSourceService = radarSourceService || new RadarSourceService({
      stateStore: this.stateStore,
      cacheDir: podcastCacheDir
    });
    this.podcastProgress = new PodcastProgress({ service: this.radarSourceService,
      configProvider: () => ({ ...this.configProvider(),
        localRepositoryDir: resolveHomePath(this.configProvider().localRepositoryDir),
        localDatabasePath: resolveHomePath(this.configProvider().localDatabasePath) }),
      transcriptRoot: this.plaudOutputDir });
    this.plaudBroker = plaudBroker || new PlaudSessionBroker({
      executable: process.execPath,
      workerPath: this.plaudWorker,
      envProvider: () => this.plaudRuntimeEnv(),
      requestTimeoutMs: 90_000,
      shutdownTimeoutMs: 40_000,
      onDiagnostic: onPlaudDiagnostic
    });
  }

  async buildMaterialIndex(rootPath) {
    const resolvedRoot = path.resolve(rootPath);
    const cached = this.materialIndexCache.get(resolvedRoot);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.promise;
    }

    const pending = (async () => {
      const entries = [];
      const directories = [resolvedRoot];
      while (directories.length && entries.length < 60000) {
        const current = directories.pop();
        let children;
        try {
          children = await fs.promises.readdir(current, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of children) {
          if (child.name.startsWith(".") || SKIPPED_MATERIAL_DIRECTORIES.has(child.name)) continue;
          const fullPath = path.join(current, child.name);
          const relativePath = path.relative(resolvedRoot, fullPath);
          if (child.isDirectory()) {
            entries.push({ path: fullPath, relativePath, name: child.name, isDirectory: true });
            directories.push(fullPath);
          } else if (child.isFile()) {
            entries.push({ path: fullPath, relativePath, name: child.name, isDirectory: false });
          }
          if (entries.length >= 60000) break;
        }
      }
      return entries;
    })();

    this.materialIndexCache.set(resolvedRoot, {
      promise: pending,
      expiresAt: Date.now() + MATERIAL_INDEX_TTL_MS
    });
    try {
      return await pending;
    } catch (error) {
      this.materialIndexCache.delete(resolvedRoot);
      throw error;
    }
  }

  async findEntityFiles(rootPath, entityName) {
    if (!rootPath || !fs.existsSync(rootPath)) return [];
    const keys = entitySearchKeys(entityName);
    if (!keys.length) return [];
    const entries = await this.buildMaterialIndex(rootPath);
    const matchingDirectories = entries
      .filter((entry) => entry.isDirectory)
      .filter((entry) => keys.some((key) => normalizedMaterialText(entry.name).includes(key)))
      .map((entry) => `${entry.path}${path.sep}`);

    const scored = entries
      .filter((entry) => !entry.isDirectory)
      .map((entry) => {
        const normalizedName = normalizedMaterialText(entry.name);
        const normalizedRelative = normalizedMaterialText(entry.relativePath);
        const directKey = keys.find((key) => normalizedName.includes(key));
        const pathKey = keys.find((key) => normalizedRelative.includes(key));
        const inMatchingDirectory = matchingDirectories.some((directory) => entry.path.startsWith(directory));
        const score = (directKey ? 120 + directKey.length : 0)
          + (pathKey ? 55 + pathKey.length : 0)
          + (inMatchingDirectory ? 90 : 0);
        return { entry, score };
      })
      .filter((item) => item.score > 0)
      .sort((left, right) => right.score - left.score || left.entry.relativePath.localeCompare(right.entry.relativePath, "zh-CN"))
      .slice(0, 24);

    return Promise.all(scored.map(async ({ entry }) => {
      let size = 0;
      let mtimeMs = 0;
      try {
        const stat = await fs.promises.stat(entry.path);
        size = stat.size;
        mtimeMs = stat.mtimeMs;
      } catch {
        // Cloud placeholders can still be opened even when metadata is temporarily unavailable.
      }
      return {
        name: entry.name,
        path: entry.path,
        relativePath: entry.relativePath,
        kind: materialKind(entry.path),
        size,
        mtimeMs
      };
    }));
  }

  async listEntityDirectoryFiles(directoryPath) {
    const resolvedRoot = path.resolve(directoryPath);
    if (!fs.existsSync(resolvedRoot)) return [];
    const files = [];
    const directories = [resolvedRoot];
    let scanned = 0;
    while (directories.length && scanned < MAX_ENTITY_MATERIAL_ENTRIES) {
      const current = directories.pop();
      let children;
      try {
        children = await fs.promises.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (child.name.startsWith(".") || SKIPPED_MATERIAL_DIRECTORIES.has(child.name)) continue;
        scanned += 1;
        const fullPath = path.join(current, child.name);
        if (child.isDirectory()) {
          directories.push(fullPath);
        } else if (child.isFile()) {
          const relativePath = path.relative(resolvedRoot, fullPath);
          const depth = relativePath.split(path.sep).length;
          const extension = path.extname(child.name).toLocaleLowerCase("en-US");
          const preferred = [
            ".md", ".markdown", ".pdf", ".doc", ".docx", ".ppt", ".pptx",
            ".xls", ".xlsx", ".csv", ".m4a", ".mp3", ".wav", ".aac",
            ".png", ".jpg", ".jpeg", ".webp", ".heic"
          ].includes(extension);
          files.push({
            path: fullPath,
            relativePath,
            name: child.name,
            score: (preferred ? 100 : 0) - depth
          });
        }
        if (scanned >= MAX_ENTITY_MATERIAL_ENTRIES) break;
      }
    }
    const selected = files
      .sort((left, right) =>
        right.score - left.score
        || left.relativePath.localeCompare(right.relativePath, "zh-CN")
      )
      .slice(0, MAX_ENTITY_MATERIAL_RESULTS);
    return Promise.all(selected.map(async (entry) => {
      let size = 0;
      let mtimeMs = 0;
      try {
        const stat = await fs.promises.stat(entry.path);
        size = stat.size;
        mtimeMs = stat.mtimeMs;
      } catch {
        // OneDrive placeholders may not expose metadata until they are hydrated.
      }
      return {
        name: entry.name,
        path: entry.path,
        relativePath: entry.relativePath,
        kind: materialKind(entry.path),
        size,
        mtimeMs
      };
    }));
  }

  entityWorkspace(request) {
    const entityType = request?.entityType === "person" ? "person" : "project";
    const recordId = String(request?.recordId || "").trim();
    if (!recordId) return "";
    const projectConfig = this.readProjectConfig();
    if (projectConfig.backend !== "local") return "";
    return this.withLocalRepository(
      projectConfig,
      (repository) => repository.recordDirectory(entityType, recordId)
    ) || "";
  }

  async entityMaterials(request) {
    const entityType = request?.entityType === "person" ? "person" : "project";
    const recordId = String(request?.recordId || "");
    const cached = this.stateStore.loadCache(CACHE_KEY)?.value;
    if (!cached) throw new Error("domi 项目与人脉缓存尚未同步。");
    const collection = entityType === "project" ? cached.projects : cached.people;
    const entity = collection?.find((item) => item.recordId === recordId);
    if (!entity) throw new Error("没有在 domi 缓存中找到该项目或人脉。");

    const projectConfig = this.readProjectConfig();
    if (projectConfig.backend === "local") {
      const entityRoot = this.entityWorkspace({ entityType, recordId });
      const files = entityRoot
        ? await this.listEntityDirectoryFiles(entityRoot)
        : [];
      return {
        entityType,
        recordId,
        searchRoot: entityRoot || projectConfig.localLibraryDir,
        workspacePath: entityRoot || undefined,
        files,
        generatedAt: Date.now()
      };
    }
    const searchRoot = entityType === "project"
      ? projectConfig.localLibraryDir
      : path.dirname(projectConfig.localLibraryDir);
    const files = await this.findEntityFiles(searchRoot, entity.name);
    return {
      entityType,
      recordId,
      searchRoot,
      workspacePath: undefined,
      files,
      generatedAt: Date.now()
    };
  }

  resolveLarkCli() {
    const bundledRuntime = resolveBundledLarkRuntime({
      appRoot: path.join(__dirname, ".."),
      resourcesPath: process.resourcesPath,
      targetArch: process.arch
    });
    if (bundledRuntime.ok) return bundledRuntime.cliPath;

    const candidates = [
      process.env.LARK_CLI_PATH,
      path.join(os.homedir(), ".npm-global", "bin", "lark-cli"),
      "/opt/homebrew/bin/lark-cli",
      "/usr/local/bin/lark-cli",
      executableFromPath("lark-cli")
    ].filter(Boolean);
    for (const candidate of candidates) {
      const executable = resolveLarkCliExecutable(candidate);
      if (executable) return executable;
    }
    return "";
  }

  findPlugin() {
    const cacheRoot = path.join(
      process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
      "plugins",
      "cache"
    );
    if (!fs.existsSync(cacheRoot)) {
      throw new Error("未找到已安装的 domi 插件。请先在 Codex 中安装 domi。 ");
    }
    const candidates = fs.readdirSync(cacheRoot, { withFileTypes: true })
      .filter((marketplace) => marketplace.isDirectory())
      .flatMap((marketplace) => {
        const baseDir = path.join(cacheRoot, marketplace.name, "domi");
        if (!fs.existsSync(baseDir)) return [];
        return fs.readdirSync(baseDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => {
            const root = path.join(baseDir, entry.name);
            const manifestPath = path.join(root, ".codex-plugin", "plugin.json");
            if (!fs.existsSync(manifestPath)) return null;
            try {
              const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
              return {
                root,
                manifest,
                marketplace: marketplace.name,
                version: manifest.version || entry.name
              };
            } catch {
              return null;
            }
          });
      })
      .filter(Boolean)
      .sort((left, right) => compareVersions(right.version, left.version)
        || Number(right.marketplace === "domi-managed") - Number(left.marketplace === "domi-managed"));
    if (!candidates.length) {
      throw new Error("domi 插件目录存在，但没有可读取的 plugin.json。 ");
    }
    return candidates[0];
  }

  readProjectConfig() {
    const settings = this.configProvider();
    const backend = settings.storageBackend === "local" ? "local" : "feishu";
    const appToken = String(settings.projectBaseToken || "").trim();
    const tableId = String(settings.projectTableId || "").trim();
    const wikiSpaceId = String(settings.wikiSpaceId || "").trim();
    const localLibraryRaw = String(
      settings.localLibraryDir
      || settings.oneDriveProjectDir
      || settings.localRepositoryDir
      || (this.domiConfigPath ? path.join(path.dirname(this.domiConfigPath), "materials") : "")
    ).trim();
    const localRepositoryRaw = String(settings.localRepositoryDir || "").trim();
    const localDatabaseRaw = String(settings.localDatabasePath || "").trim();
    if (backend === "local") {
      if (!localRepositoryRaw || !localDatabaseRaw) {
        throw new Error("domi 本地资料库尚未配置。请在 domi 设置的“资料连接”中选择本地资料库目录。 ");
      }
      return {
        backend,
        appToken: "",
        tableId: "",
        wikiSpaceId: "",
        localLibraryDir: resolveHomePath(localRepositoryRaw),
        localDatabasePath: resolveHomePath(localDatabaseRaw)
      };
    }
    if (!appToken || !tableId || !wikiSpaceId) {
      throw new Error("domi 项目库连接尚未配置。请在 domi 设置的“资料连接”中连接飞书并自动设置资料库。 ");
    }
    return {
      backend,
      appToken,
      tableId,
      wikiSpaceId,
      localLibraryDir: resolveHomePath(localLibraryRaw),
      localDatabasePath: localDatabaseRaw ? resolveHomePath(localDatabaseRaw) : ""
    };
  }

  readRadarConfig() {
    const settings = this.configProvider();
    if (settings.storageBackend === "local") {
      const localLibraryDir = resolveHomePath(settings.localRepositoryDir);
      const localDatabasePath = resolveHomePath(settings.localDatabasePath);
      if (!localLibraryDir || !localDatabasePath) {
        throw new Error("domi 本地行业动态库尚未配置。请在 domi 设置的“资料连接”中选择本地资料库目录。 ");
      }
      return {
        backend: "local",
        appToken: "",
        tableId: "",
        baseUrl: "",
        localLibraryDir,
        localDatabasePath
      };
    }
    const appToken = String(settings.radarBaseToken || "").trim();
    const tableId = String(settings.radarTableId || "").trim();
    if (!appToken || !tableId) {
      throw new Error("domi 行业动态连接尚未配置。请在 domi 设置的“资料连接”中填写行业动态 Base。 ");
    }
    return { backend: "feishu", appToken, tableId, baseUrl: "" };
  }

  withLocalRepository(source, callback) {
    const repository = new LocalDomiRepository({
      databasePath: source.localDatabasePath,
      libraryDir: source.localLibraryDir
    });
    try {
      const result = callback(repository);
      if (result && typeof result.then === "function") {
        return result.finally(() => repository.close());
      }
      repository.close();
      return result;
    } catch (error) {
      repository.close();
      throw error;
    }
  }

  async syncLocalRepository(source, { reindex = false } = {}) {
    const key = `${path.resolve(source.localDatabasePath)}\n${path.resolve(source.localLibraryDir)}\n${reindex ? "reindex" : "snapshot"}`;
    const active = this.localSyncPromises.get(key);
    if (active) return active;
    const pending = Promise.resolve().then(() => this.localSyncRunner(source, { reindex }));
    this.localSyncPromises.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.localSyncPromises.get(key) === pending) {
        this.localSyncPromises.delete(key);
      }
    }
  }

  async runJson(binary, args, options = {}) {
    const execute = async () => {
      if (options.queue === "plaud") this.assertPlaudReaderAvailable();
      if (options.queue === "plaud" && this.plaudShuttingDown) {
        throw new Error("domi 正在退出，已取消尚未开始的 PLAUD 操作。");
      }
      if (options.requirePlaudEnabled && !this.plaudEnabled()) throw new Error("PLAUD 已停用，已取消后续读取。");
      if (options.queue === "plaud" && options.releasePlaudSession) {
        // Keep Profile release and the CLI owner in the same queue operation.
        // A concurrent read must not restart the broker between these steps.
        await this.stopPlaudBackgroundSession(options.releasePlaudSession);
        if (this.plaudShuttingDown) {
          throw new Error("domi 正在退出，已取消尚未开始的 PLAUD 操作。");
        }
        if (options.requirePlaudEnabled && !this.plaudEnabled()) throw new Error("PLAUD 已停用，已取消后续读取。");
      }
      // Releasing the old browser awaits Profile shutdown. Login/logout can
      // invalidate this sync during that wait, so recheck immediately before
      // constructing/spawning its CLI without another asynchronous gap.
      if (options.queue === "plaud") this.assertPlaudReaderAvailable();
      let stdout;
      try {
        const commandOptions = {
          cwd: options.cwd || os.homedir(),
          timeout: options.timeout || 60000,
          maxBuffer: 24 * 1024 * 1024,
          env: {
            ...process.env,
            LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
            LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
            ...(options.env || {})
          }
        };
        ({ stdout } = options.queue === "plaud"
          ? await this.execTrackedPlaudFile(binary, args, commandOptions)
          : await execFileAsync(binary, args, commandOptions));
      } catch (error) {
        let value;
        if (options.queue === "plaud") {
          try { value = JSON.parse(String(error?.stdout || "").trim()); } catch { /* Non-JSON failures use the safe command message. */ }
        }
        if (value?.ok === false && options.acceptPlaudSyncResults && Array.isArray(value.results)) return value;
        const failure = new Error(commandErrorMessage(error, binary, options));
        if (value?.ok === false) Object.assign(failure, plaudErrorDetails({ ...value,
          code: value.errorCode || value.code, message: failure.message }));
        throw failure;
      }
      const value = JSON.parse(stdout.trim());
      if (value?.ok === false) {
        // Sync failures may still contain committed per-record artifacts and
        // an explicit zero-submission discovery receipt. Preserve that result.
        if (options.acceptPlaudSyncResults && Array.isArray(value.results)) return value;
        const message = typeof value.error === "string" ? value.error : value.error?.message;
        const failure = new Error(message || "domi 命令执行失败。 ");
        if (options.queue === "plaud") Object.assign(failure, plaudErrorDetails({ ...value,
          code: value.errorCode || value.code, message: failure.message }));
        throw failure;
      }
      return value;
    };
    if (options.queue === "lark") return this.larkCommandQueue.run(execute);
    if (options.queue === "plaud") return this.enqueuePlaudOperation(execute);
    return execute();
  }

  execTrackedPlaudFile(binary, args, options = {}) {
    return new Promise((resolve, reject) => {
      let timeoutTimer = null;
      let forceTimer = null;
      let timedOut = false;
      const child = execFile(binary, args, {
        cwd: options.cwd,
        maxBuffer: options.maxBuffer,
        env: options.env
      }, (error, stdout, stderr) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (forceTimer) clearTimeout(forceTimer);
        this.plaudChildProcesses.delete(child);
        if (error || timedOut) {
          const failure = error || new Error("PLAUD command timed out");
          failure.stdout = stdout;
          failure.stderr = stderr;
          if (timedOut) {
            failure.killed = true;
            failure.code = "ETIMEDOUT";
          }
          reject(failure);
          return;
        }
        resolve({ stdout, stderr });
      });
      this.plaudChildProcesses.add(child);
      const timeoutMs = Math.max(1_000, Number(options.timeout) || 60_000);
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        forceTimer = setTimeout(() => {
          if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
        }, 40_000);
        forceTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    });
  }

  plaudPaths(pluginInput) {
    const plugin = pluginInput || this.findPlugin();
    return {
      plugin,
      script: path.join(plugin.root, "skills", "plaud", "scripts", "plaud.js")
    };
  }

  plaudRuntimeEnv() {
    const nodePaths = [
      this.playwrightNodeModules,
      ...String(process.env.NODE_PATH || "").split(path.delimiter)
    ].filter(Boolean);
    return {
      ELECTRON_RUN_AS_NODE: "1",
      ...(this.domiConfigPath ? { DOMI_CONFIG_PATH: this.domiConfigPath } : {}),
      ...(this.mediaRuntime.ffmpegPath
        ? { DOMI_FFMPEG_PATH: this.mediaRuntime.ffmpegPath }
        : {}),
      ...(this.mediaRuntime.ffprobePath
        ? { DOMI_FFPROBE_PATH: this.mediaRuntime.ffprobePath }
        : {}),
      ...(nodePaths.length ? { NODE_PATH: [...new Set(nodePaths)].join(path.delimiter) } : {})
    };
  }

  plaudEnabled() {
    return this.configProvider().plaudConnectionMode !== "disabled";
  }

  listRadarSources() {
    return this.radarSourceService.list();
  }

  saveRadarSource(request = {}) {
    return this.radarSourceService.save(request);
  }

  deleteRadarSource(request = {}) {
    return this.radarSourceService.delete(request.sourceId || request.id || request);
  }

  async syncRadarSources(request = {}) {
    return this.radarSourceService.sync(request);
  }

  async updatePodcastProgress(request = {}, options = {}) {
    return this.podcastProgress.update(request, options);
  }

  async processPodcastEpisode(request = {}) {
    const jobId = String(request.jobId || "").trim();
    if (!jobId) throw new Error("缺少要处理的播客任务 ID。");
    const existing = this.podcastProcessPromises.get(jobId);
    if (existing) return existing;
    if (this.plaudReaderPaused()) return { ok: true, paused: true };
    const pending = this.plaudDrainContext.run({ scope: this.plaudSnapshotScope() }, () => this.processPodcastEpisodeOnce(jobId, request))
      .finally(() => this.podcastProcessPromises.delete(jobId));
    this.podcastProcessPromises.set(jobId, pending);
    return pending;
  }

  async processPodcastEpisodeOnce(jobId, request = {}) {
    if (!this.plaudEnabled()) {
      throw new Error("PLAUD 未启用。请先在 domi 设置的“录音转写”中连接自己的 PLAUD 账号。");
    }
    const job = this.radarSourceService.getJob(jobId);
    if (job.status === "transcript_ready" && job.transcriptPath && fs.existsSync(job.transcriptPath)) {
      return {
        ok: true,
        reused: true,
        job,
        transcriptPath: job.transcriptPath,
        plaudFileId: job.plaudFileId || "",
        audioRemoved: !job.localAudioPath
      };
    }

    let audioPath = job.localAudioPath;
    try {
      if (!audioPath || !fs.existsSync(audioPath)) {
        const downloaded = await this.radarSourceService.download(job.id, {
          maxBytes: request.maxBytes,
          timeoutMs: request.downloadTimeoutMs
        });
        audioPath = downloaded.path;
      }
      this.radarSourceService.updateJob(job.id, {
        status: "transcribing",
        localAudioPath: audioPath,
        error: ""
      });

      // `transcribe-local` is the PLAUD upload workflow: it uploads this
      // downloaded public episode to the user's own PLAUD account, asks PLAUD
      // to generate the transcript, then downloads the result. It does not run
      // a local ASR model despite the historical command name.
      const { script } = this.plaudPaths();
      const timeoutSec = Math.min(Math.max(Number(request.timeoutSec) || 1800, 60), 7200);
      const pollSec = Math.min(Math.max(Number(request.pollSec) || 8, 3), 300);
      const outputDir = path.join(this.plaudOutputDir, "podcasts", job.sourceId, job.id);
      const result = await this.runJson(process.execPath, [
        script,
        "transcribe-local",
        audioPath,
        outputDir,
        String(timeoutSec),
        String(pollSec),
        job.title
      ], {
        timeout: (timeoutSec + 180) * 1000,
        label: "播客上传 PLAUD 并生成文字稿",
        queue: "plaud",
        releasePlaudSession: "podcast-transcription",
        env: this.plaudRuntimeEnv()
      });
      const transcriptPath = String(result.transcriptPath || "");
      if (!transcriptPath || !fs.existsSync(transcriptPath)) {
        throw new Error("PLAUD 已完成处理，但没有返回可读取的文字稿文件。");
      }
      let audioRemoved = false;
      if (request.keepAudio !== true) {
        audioRemoved = await this.radarSourceService.removeAudio(audioPath);
      }
      const updated = this.radarSourceService.updateJob(job.id, {
        status: "transcript_ready",
        localAudioPath: audioRemoved ? "" : audioPath,
        transcriptPath,
        plaudFileId: String(result.fileId || ""),
        error: ""
      }).job;
      return {
        ok: true,
        reused: Boolean(result.reused),
        job: updated,
        transcriptPath,
        plaudFileId: updated.plaudFileId,
        audioRemoved
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const updated = this.radarSourceService.updateJob(job.id, {
        status: "failed",
        localAudioPath: audioPath && fs.existsSync(audioPath) ? audioPath : "",
        error: message
      }).job;
      return { ok: false, job: updated, error: message };
    }
  }

  plaudBrokerSessionKey(plugin, browser, settings = this.configProvider()) {
    const fingerprint = [
      String(settings.plaudConnectionMode || ""),
      String(browser || ""),
      String(this.domiConfigPath || "")
    ].join("\u0000");
    if (fingerprint !== this.plaudConfigFingerprint) {
      this.plaudConfigFingerprint = fingerprint;
      this.plaudConfigGeneration += 1;
    }
    return [plugin.root, browser, this.plaudConfigGeneration].join("\u0000");
  }

  async runPlaudWorker(command, args = [], pluginInput, options = {}) {
    const assertScope = () => {
      if (options.expectedScope && options.expectedScope !== this.plaudSnapshotScope()) {
        throw Object.assign(new Error("录音连接已变化，已取消旧连接的文字稿读取。"), { code: "PLAUD_CONTEXT_SCOPE_CHANGED" });
      }
    };
    assertScope();
    this.assertPlaudReaderAvailable();
    if (!this.plaudEnabled()) {
      throw new Error("PLAUD 未启用。请先在 domi 设置的“录音转写”中开启。");
    }
    const { plugin } = this.plaudPaths(pluginInput);
    const settings = this.configProvider();
    const browser = this.normalizePlaudBrowser(settings.plaudBrowser);
    const sessionKey = this.plaudBrokerSessionKey(plugin, browser, settings);
    const cooldownKey = `${this.plaudRecoveryScope()}\0${plugin.root}`;
    return this.enqueuePlaudOperation(async () => {
      assertScope();
      this.assertPlaudReaderAvailable();
      if (this.plaudShuttingDown) {
        throw new Error("domi 正在退出，已取消尚未开始的 PLAUD 操作。");
      }
      if (!this.plaudEnabled()) throw new Error("PLAUD 已停用，已取消后续读取。");
      const priorFailure = this.plaudReadCooldowns.get(cooldownKey);
      const remainingCooldown = (priorFailure?.retryAt || 0) - Date.now();
      // Both background and explicit sync reads share this circuit breaker.
      // A suppressed read returns the original diagnosis and fixed retryAt;
      // it must not lengthen the outage or launch another private browser.
      if (remainingCooldown > 0 && (command === "list"
        || (command === "connection" && priorFailure.error.code === "PLAUD_RATE_LIMITED"))) {
        throw Object.assign(new Error(priorFailure.error.message), priorFailure.error, { retryAfterMs: remainingCooldown });
      }
      try {
        const result = await this.plaudBroker.request(
          command,
          args,
          plugin.root,
          {
            timeoutMs: command === "download" ? Math.min(Math.max(Number(options.timeoutMs) || 30_000, 1000), 30_000) : 90_000,
            ...(Number.isFinite(options.deadlineAt) ? { deadlineAt: options.deadlineAt } : {}),
            sessionKey
          }
        );
        if (["list", "connection"].includes(command) && result?.ok !== false) this.plaudReadCooldowns.delete(cooldownKey);
        return result;
      } catch (error) {
        if (["list", "connection"].includes(command) && isRetryablePlaudReadFailure(error)) {
          const details = plaudErrorDetails(error);
          const failures = Math.min((priorFailure?.failures || 0) + 1, 5);
          const retryAfterMs = Math.max(Math.min(15_000 * 2 ** (failures - 1), 120_000), details.retryAfterMs || 0);
          this.plaudReadCooldowns.set(cooldownKey, { failures, retryAt: Date.now() + retryAfterMs,
            error: { ...details, message: safePlaudWorkerError(error) } });
          // Only the selected account/plugin can influence its next read.
          if (this.plaudReadCooldowns.size > 8) this.plaudReadCooldowns.delete(this.plaudReadCooldowns.keys().next().value);
          Object.assign(error, details, { retryAfterMs });
        }
        throw error;
      }
    });
  }

  async stopPlaudBackgroundSession(reason = "app-request") {
    await this.plaudBroker.stop(reason);
  }

  enqueuePlaudOperation(operation) {
    // TaskQueue starts queued callbacks from the preceding job's finally. Bind
    // the caller's context explicitly so a started sync retains its drain right
    // without lending that right to an unrelated background request behind it.
    const context = this.plaudDrainContext?.getStore();
    return this.plaudCommandQueue.run(() => this.plaudDrainContext
      ? this.plaudDrainContext.run(context, operation) : operation());
  }

  plaudReaderPaused() {
    return Boolean(this.plaudWorkflowOwners?.size || this.plaudWorkflowHandoffPromise)
      && !this.plaudDrainContext?.getStore();
  }

  assertPlaudReaderAvailable() {
    const scope = this.plaudDrainContext?.getStore()?.scope;
    if (scope && scope !== this.plaudSnapshotScope()) throw new Error("PLAUD_READER_SCOPE_CHANGED: 录音连接设置已变化，已取消旧连接的后续读取。");
    const recoveryScope = this.plaudDrainContext?.getStore()?.recoveryScope;
    if (recoveryScope && recoveryScope !== this.plaudRecoveryScope()) throw new Error("PLAUD_READER_SCOPE_CHANGED: PLAUD 登录已变化，已取消旧连接的同步。");
    if (this.plaudReaderPaused()) throw new Error("PLAUD_WORKFLOW_IN_USE: PLAUD 正由录音任务使用。");
  }

  plaudAccountScopeKey(browser) {
    const profile = [this.normalizePlaudBrowser(browser), this.domiConfigPath].join("\0");
    return `plaud:account-epoch:v1:${crypto.createHash("sha256").update(profile).digest("hex")}`;
  }

  invalidatePlaudAccountSnapshot(browser) {
    const key = this.plaudAccountScopeKey(browser);
    const epoch = crypto.randomUUID();
    // Persist before login/logout can change the Profile. Old successful rows
    // remain unreachable even if login fails or the app restarts mid-operation.
    this.stateStore?.saveCache?.(key, { epoch });
    this.plaudAccountEpochs.set(key, epoch);
    this.plaudVerifiedSnapshot = null;
    this.plaudReadCooldowns.clear();
    this.plaudRecoveryEpoch = crypto.randomUUID();
  }

  plaudAccountEpoch(browser = this.configProvider().plaudBrowser) {
    const key = this.plaudAccountScopeKey(browser);
    return this.stateStore?.loadCache?.(key)?.value?.epoch || this.plaudAccountEpochs.get(key) || "";
  }

  plaudSnapshotScope() {
    const settings = this.configProvider();
    const browser = this.normalizePlaudBrowser(settings.plaudBrowser);
    const epoch = this.plaudAccountEpoch(browser);
    const profile = [settings.plaudConnectionMode, browser, this.domiConfigPath].join("\0");
    // Existing scoped v1 snapshots remain usable for the selected Profile.
    // Once an explicit account action occurs, its durable epoch is mandatory.
    return typeof epoch === "string" && epoch ? `${profile}\0${epoch}` : profile;
  }

  plaudRecoveryScope() {
    return crypto.createHash("sha256").update(`${this.plaudSnapshotScope()}\0${this.plaudRecoveryEpoch}`).digest("hex");
  }

  plaudListCacheKey(scope) {
    // Old unscoped snapshots cannot establish which browser supplied their
    // rows. Read and write only the captured request scope, including failures
    // after switching away and back to a previously verified browser.
    return `${PLAUD_LIST_CACHE_KEY}:${crypto.createHash("sha256").update(scope).digest("hex")}`;
  }

  loadPlaudSuccessfulSnapshot(scope = this.plaudSnapshotScope()) {
    const cached = this.stateStore?.loadCache?.(this.plaudListCacheKey(scope))?.value;
    if (!cached || cached.ok === false || cached.stale === true || !Array.isArray(cached.items) || !Number.isFinite(cached.syncedAt) || cached.syncedAt <= 0) return null;
    if (cached.items.some(item => !item || typeof item.fileId !== "string" || !item.fileId)) return null;
    return cached;
  }

  cachedPlaudSnapshot(request = {}) {
    const scope = this.plaudSnapshotScope();
    const previous = this.plaudEnabled() ? this.loadPlaudSuccessfulSnapshot(scope) : null;
    const limit = Math.min(Math.max(Number(request.limit) || 50, 1), 100);
    const offset = Math.min(Math.max(Number(request.offset) || 0, 0), 10_000);
    const workflowById = new Map(this.loadPlaudWorkflowRecords().map(item => [String(item.fileId), item]));
    // Local workflow records alone do not establish account ownership. Only
    // enrich IDs in this Profile's successful remote snapshot, never add rows.
    const items = (previous?.items || []).slice(offset, offset + limit).map(item => {
      const record = workflowById.get(item.fileId);
      return { ...item, hasTranscript: Boolean(item.hasTranscript) || plaudRecordReady(record),
        processing: plaudRecordReady(record) ? false : Boolean(item.processing), ...this.plaudWorkflowFields(record) };
    }).sort(comparePlaudItems);
    return {
      ok: Boolean(previous), cached: Boolean(previous), cacheVerified: Boolean(previous), stale: true,
      cacheInvalidated: !previous && Boolean(this.plaudAccountEpoch()),
      syncedAt: previous?.syncedAt || 0, lastSuccessfulAt: previous?.syncedAt || undefined,
      pendingCount: Number(previous?.pendingCount) || 0,
      queueCount: items.filter(item => item.queueStage && !PLAUD_FINAL_WORKFLOW_STAGES.has(item.queueStage)).length,
      pageOffset: offset, pageSize: limit, hasMore: false, nextOffset: offset,
      items, remoteStatus: previous ? "verification_pending" : "not_loaded",
      retryable: false, recoveryScope: this.plaudRecoveryScope(), warning: "", error: ""
    };
  }

  pausedPlaudSnapshot() {
    const cached = this.cachedPlaudSnapshot();
    const previous = this.plaudVerifiedSnapshot?.scope === this.plaudSnapshotScope()
      ? this.plaudVerifiedSnapshot.snapshot : null;
    return {
      ...(previous || cached), ok: true, paused: true, stale: true,
      hasMore: false, nextOffset: 0, remoteStatus: "workflow_in_use",
      retryable: false, warning: "", error: ""
    };
  }

  pausedPlaudSync() {
    return { ...summarizePlaudSync([]), ok: true, paused: true, status: "paused",
      snapshot: this.pausedPlaudSnapshot(), resumePendingCount: 0, warning: "", error: "" };
  }

  supersededPlaudSnapshot() {
    return { ok: true, superseded: true, stale: true, items: [], pendingCount: 0,
      queueCount: 0, hasMore: false, nextOffset: 0, remoteStatus: "verification_pending",
      retryable: true, error: "", warning: "" };
  }

  publishPlaudReaderAvailability() {
    const available = !this.plaudWorkflowOwners.size && !this.plaudWorkflowHandoffPromise;
    try {
      this.onPlaudReaderAvailability({ available, activeOwners: this.plaudWorkflowOwners.size,
        browser: this.normalizePlaudBrowser(this.configProvider().plaudBrowser),
        generation: ++this.plaudReaderGeneration });
    } catch { /* A closed renderer must not strand a Profile reservation. */ }
  }

  async reservePlaudForWorkflow(runId) {
    const id = String(runId || "");
    if (!id) throw new Error("PLAUD 工作流缺少任务标识。");
    let entry = this.plaudWorkflowWaiters.get(id);
    if (!entry) {
      let resolve;
      const promise = new Promise(yes => { resolve = yes; });
      entry = { promise, resolve };
      this.plaudWorkflowWaiters.set(id, entry);
      this.plaudWorkflowOwners.add(id);
      this.publishPlaudReaderAvailability();
    }
    if (!this.plaudActiveWorkflowOwner && !this.plaudWorkflowHandoffPromise) {
      // Existing batch recovery retains a private async context, so all of its
      // internal reads/downloads can finish after new background work is gated.
      const started = [this.plaudSyncPromise, ...this.podcastProcessPromises.values()].filter(Boolean);
      const handoff = Promise.allSettled(started)
        .then(() => this.enqueuePlaudOperation(() => this.stopPlaudBackgroundSession("codex-plaud-workflow")))
        .finally(() => {
          if (this.plaudWorkflowHandoffPromise !== handoff) return;
          this.plaudWorkflowHandoffPromise = null;
          if (!this.plaudWorkflowOwners.size) this.publishPlaudReaderAvailability();
        });
      this.plaudWorkflowHandoffPromise = handoff;
    }
    try {
      // Cancelling a queued task resolves its entry immediately; the shared
      // handoff still keeps readers paused until all earlier work has drained.
      if (this.plaudWorkflowHandoffPromise) {
        await Promise.race([this.plaudWorkflowHandoffPromise, entry.promise]);
      }
      if (this.plaudWorkflowOwners.has(id)) this.grantNextPlaudWorkflowOwner();
      if (!await entry.promise || !this.plaudWorkflowOwners.has(id)) {
        throw Object.assign(new Error("已取消等待 PLAUD 浏览器的任务。"), { code: "DOMI_CODEX_RUN_CANCELLED" });
      }
    }
    catch (error) { this.releasePlaudWorkflow(runId); throw error; }
  }

  grantNextPlaudWorkflowOwner() {
    if (this.plaudActiveWorkflowOwner || this.plaudWorkflowHandoffPromise) return;
    const next = this.plaudWorkflowWaiters.entries().next().value;
    if (!next) return;
    this.plaudActiveWorkflowOwner = next[0];
    next[1].resolve(true);
  }

  releasePlaudWorkflow(runId) {
    const id = String(runId || "");
    if (!this.plaudWorkflowOwners.delete(id)) return;
    const entry = this.plaudWorkflowWaiters.get(id);
    this.plaudWorkflowWaiters.delete(id);
    entry?.resolve(false);
    if (this.plaudActiveWorkflowOwner === id) {
      this.plaudActiveWorkflowOwner = "";
      this.grantNextPlaudWorkflowOwner();
    }
    this.publishPlaudReaderAvailability();
  }

  plaudWorkflowNeedsBrowser(payload = {}) {
    return this.plaudWorkflowPlan(payload).requiresBrowser;
  }

  plaudWorkflowPlan(payload = {}) {
    const access = payload.plaudAccess;
    let transcriptPath = "", fileId = "";
    if (access?.kind === "local_transcript" && readablePlaudTranscript(access.transcriptPath)) {
      transcriptPath = access.transcriptPath;
    }
    if (access?.kind === "recording") {
      const record = this.loadPlaudWorkflowRecords().find(item => item.fileId === access.fileId);
      if (plaudRecordReady(record)) { transcriptPath = record.transcriptPath; fileId = record.fileId; }
    }
    if (transcriptPath) return { requiresBrowser: false, runtimeContext: [
      "[domi 本轮 PLAUD 本地执行约束]",
      `客户端已校验可读取的本地文字稿：${JSON.stringify({ fileId, transcriptPath })}。`,
      "本轮仅使用该文字稿与本地工作流状态整理、核验和归档。禁止打开 PLAUD 浏览器/Profile 或执行远端 doctor、connection、login、list、status、download、transcribe、sync 等命令；不需要再次检测 PLAUD 连接。",
      "允许读取本地资料及执行本地 workflow、verify 和 queue-update。若该文字稿后来缺失或不可读取，停止并说明缺失，不能自行转为远端同步、重新下载或生成；远端操作须作为单独的 PLAUD 连接/同步任务执行。"
    ].join("\n") };
    const requiresBrowser = Boolean(access && ["recording", "local_transcript", "remote"].includes(access.kind))
      || ["domi-router", "plaud-connection-assist"].includes(String(payload.workflowId || ""));
    return { requiresBrowser, runtimeContext: "" };
  }

  plaudWorkflowCompletion(request = {}) {
    return readPlaudWorkflowCompletion({
      fileId: request.fileId,
      stateFile: this.plaudStateFile,
      // Verification only reads local artifacts and receipts. It must remain
      // available while a recording task owns the browser profile.
      verifyNotes: fileId => this.runJson(process.execPath,
        [this.plaudPaths().script, "verify", fileId],
        { timeout: 15_000, env: this.plaudRuntimeEnv() })
    });
  }

  plaudContextAccountScope() {
    return this.plaudEnabled() ? crypto.createHash("sha256").update(this.plaudSnapshotScope()).digest("hex") : "";
  }

  getPlaudContextService() {
    if (!this.plaudContextService) this.plaudContextService = new PlaudContextService({
      stateStore: this.stateStore,
      currentScope: () => this.plaudContextAccountScope(),
      metadataForRecording: (scope, fileId) => {
        if (scope !== this.plaudContextAccountScope()) return null;
        const cached = this.loadPlaudSuccessfulSnapshot()?.items?.find(item => item.fileId === fileId);
        if (cached) return cached;
        return this.plaudContextSeenRecords.scope === this.plaudSnapshotScope()
          ? this.plaudContextSeenRecords.items.get(fileId) : null;
      },
      runCommand: (command, fileId, payload) => runPlaudContextCommand({
        execFile: this.execFileFactory, executable: process.execPath, script: this.plaudPaths().script,
        command, fileId, payload,
        env: { ...process.env, ...this.plaudRuntimeEnv(), DOMI_PLAUD_STATE_DIR: path.dirname(this.plaudStateFile) }
      })
    });
    return this.plaudContextService;
  }

  async preparePlaudContext(request = {}) {
    const service = this.getPlaudContextService();
    const prepared = await service.prepare(request);
    if (!["PLAUD_CONTEXT_TRANSCRIPT_REQUIRED", "PLAUD_CONTEXT_RECORD_NOT_FOUND"].includes(prepared.errorCode)) return prepared;
    const scope = this.plaudSnapshotScope();
    const accountScope = this.plaudContextAccountScope();
    if (!accountScope || (request.accountScope && request.accountScope !== accountScope)) return prepared;
    const fileId = request.fileId;
    // Only this connection's successful list can authorize trying an existing
    // remote transcript/summary. Workflow-only rows and old owner caches cannot.
    const remote = this.loadPlaudSuccessfulSnapshot(scope)?.items.find(item => item.fileId === fileId)
      || (this.plaudContextSeenRecords.scope === scope ? this.plaudContextSeenRecords.items.get(fileId) : null);
    if (!(remote?.hasTranscript === true || remote?.hasSummary === true) || !/^[A-Za-z0-9_-]{12,80}$/.test(fileId || "")) return prepared;
    const key = `${accountScope}:${fileId}`;
    const downloadFailure = error => {
      const details = plaudErrorDetails(error);
      return { ok: false, fileId, errorCode: details.code,
        error: ["PLAUD_TRANSCRIPT_NOT_READY", "PLAUD_TRANSCRIPT_PENDING", "PLAUD_TRANSCRIPT_EMPTY"].includes(details.code)
          ? "这条录音的文字稿尚未就绪，请稍后重新读取，填写内容已保留。" : safePlaudWorkerError(error),
        errorStage: "download" };
    };
    const reprepare = async () => {
      const result = await service.prepare(request);
      if (result.ok && request.expectedTranscriptSha256 && result.transcript?.sha256 !== request.expectedTranscriptSha256) {
        return downloadFailure(Object.assign(new Error("文字稿已更新，请重新打开这条录音，填写内容已保留。"), { code: "PLAUD_CONTEXT_TRANSCRIPT_CHANGED" }));
      }
      return result;
    };
    if (this.plaudContextDownloads.has(key)) {
      try {
        await this.plaudContextDownloads.get(key);
        return await reprepare();
      } catch (error) { return downloadFailure(error); }
    }
    const assertScope = () => {
      if (scope !== this.plaudSnapshotScope() || accountScope !== this.plaudContextAccountScope()) {
        throw Object.assign(new Error("录音账号或连接设置已变化，请重新打开当前录音。"), { code: "PLAUD_CONTEXT_SCOPE_CHANGED" });
      }
      if (this.plaudShuttingDown) throw Object.assign(new Error("domi 正在退出，已保留填写内容。"), { code: "PLAUD_CONTEXT_UNAVAILABLE" });
    };
    const protectedRecord = record => record && (record.contextReceipt
      || ["provided", "skipped"].includes(record.contextStatus)
      || (record.stage && !["transcript_ready", "context_pending"].includes(record.stage) && !PLAUD_RECOVERY_STAGES.has(record.stage)));
    const download = (async () => {
      assertScope();
      const existing = this.loadPlaudWorkflowRecords().find(item => item.fileId === fileId);
      if (plaudRecordReady(existing) || protectedRecord(existing)) return;
      const outputDir = path.join(this.plaudOutputDir, "context-intake", accountScope, fileId, crypto.randomUUID());
      const downloaded = await this.runPlaudWorker("download", [fileId, outputDir], undefined,
        { timeoutMs: 30_000, expectedScope: scope });
      assertScope();
      const insideOutput = file => typeof file === "string" && path.isAbsolute(file)
        && path.relative(outputDir, file) && path.relative(outputDir, file) !== ".." && !path.relative(outputDir, file).startsWith(`..${path.sep}`)
        && !path.isAbsolute(path.relative(outputDir, file));
      if (downloaded?.ok !== true || downloaded.fileId !== fileId || !insideOutput(downloaded.transcriptPath)) {
        throw Object.assign(new Error("文字稿下载未返回这条录音的有效文件，已保留填写内容。"), { code: "PLAUD_CONTEXT_TRANSCRIPT_REQUIRED" });
      }
      const stat = fs.lstatSync(downloaded.transcriptPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > 32 * 1024 * 1024) {
        throw Object.assign(new Error("下载的文字稿不可读取，已保留填写内容。"), { code: "PLAUD_CONTEXT_TRANSCRIPT_REQUIRED" });
      }
      if (request.expectedTranscriptSha256
        && crypto.createHash("sha256").update(fs.readFileSync(downloaded.transcriptPath)).digest("hex") !== request.expectedTranscriptSha256) {
        throw Object.assign(new Error("文字稿已更新，未覆盖之前的会议信息，请重新打开这条录音。"), { code: "PLAUD_CONTEXT_TRANSCRIPT_CHANGED" });
      }
      await this.mutatePlaudQueue(state => {
        assertScope();
        const current = state.records?.[fileId];
        if (plaudRecordReady(current) || protectedRecord(current)) return false;
        if (!state.records || typeof state.records !== "object" || Array.isArray(state.records)) throw new Error("Invalid PLAUD queue");
        state.records[fileId] = { fileId, fileName: remote.fileName || "", createdAt: remote.createdAt,
          duration: remote.duration, ...current, transcriptPath: downloaded.transcriptPath,
          ...(insideOutput(downloaded.transcriptRawPath) ? { transcriptRawPath: downloaded.transcriptRawPath } : {}),
          stage: current?.stage === "context_pending" ? "context_pending" : "transcript_ready",
          syncOutcome: "ready", retryable: false, errorCode: "", error: "", updatedAt: new Date().toISOString() };
        return true;
      }, { createIfMissing: true });
      assertScope();
    })();
    this.plaudContextDownloads.set(key, download);
    try {
      await download;
      return await reprepare();
    } catch (error) {
      return downloadFailure(error);
    } finally {
      if (this.plaudContextDownloads.get(key) === download) this.plaudContextDownloads.delete(key);
    }
  }
  savePlaudContext(request = {}) { return this.getPlaudContextService().save(request); }
  savePlaudContextDraft(request = {}) { return this.getPlaudContextService().saveDraft(request); }
  preparePlaudRecall(request = {}) { return this.getPlaudContextService().prepareRecall(request); }
  savePlaudRecall(request = {}) { return this.getPlaudContextService().saveRecall(request); }

  criticalOperationSnapshot() {
    const plaudQueue = this.plaudCommandQueue.snapshot();
    const larkQueue = this.larkCommandQueue.snapshot();
    const snapshot = {
      plaud: plaudQueue.activeCount + plaudQueue.pendingCount + this.plaudChildProcesses.size
        + (this.plaudSyncPromise ? 1 : 0) + this.plaudContextDownloads.size,
      lark: larkQueue.activeCount
        + larkQueue.pendingCount
        + (this.feishuAppConfiguration && !this.feishuAppConfiguration.settled ? 1 : 0),
      podcasts: this.podcastProcessPromises.size,
      databaseWrites: this.databaseMaterializationQueues.size + (this.plaudContextService?.activeWrites || 0)
    };
    return {
      ...snapshot,
      total: Object.values(snapshot).reduce((sum, count) => sum + count, 0)
    };
  }

  async shutdownAllPlaudOperations(reason = "app-quit") {
    this.plaudShuttingDown = true;
    this.plaudCommandQueue.cancelPending(
      new Error("domi 正在退出，已取消尚未开始的 PLAUD 操作。")
    );
    const feishuConfigurationChild = this.feishuAppConfiguration?.child;
    if (
      feishuConfigurationChild
      && feishuConfigurationChild.exitCode == null
      && feishuConfigurationChild.signalCode == null
    ) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(deadlineTimer);
          resolve();
        };
        const deadlineTimer = setTimeout(() => {
          feishuConfigurationChild.kill?.("SIGKILL");
          finish();
        }, 3_000);
        deadlineTimer.unref?.();
        feishuConfigurationChild.once?.("close", finish);
        feishuConfigurationChild.kill?.("SIGTERM");
      });
    }
    await this.stopPlaudBackgroundSession(reason);
    const children = [...this.plaudChildProcesses];
    if (children.length) await Promise.all(children.map((child) => new Promise((resolve) => {
      if (child.exitCode != null || child.signalCode != null) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceKillTimer);
        clearTimeout(hardDeadlineTimer);
        resolve();
      };
      const forceKillTimer = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
      }, 40_000);
      forceKillTimer.unref?.();
      // SIGKILL is only the fallback; normally resolve on the real close event.
      // Keep a final bound so app shutdown can never hang forever on a broken OS handle.
      const hardDeadlineTimer = setTimeout(finish, 45_000);
      hardDeadlineTimer.unref?.();
      child.once("close", finish);
      child.kill("SIGTERM");
    })));
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const queue = this.plaudCommandQueue.snapshot();
      if (queue.activeCount === 0 && queue.pendingCount === 0 && this.plaudChildProcesses.size === 0) break;
      await this.sleep(10);
    }
  }

  async ensureIntakeTimeFields(pluginInput) {
    const plugin = pluginInput || this.findPlugin();
    const settings = this.configProvider();
    const readinessKey = [
      plugin.version || plugin.manifest?.version || "",
      settings.projectBaseToken || "",
      settings.projectTableId || "",
      settings.peopleBaseToken || "",
      settings.peopleTableId || ""
    ].join("\u0000");
    if (this.intakeFieldsReadyKey === readinessKey) {
      return { ok: true, cached: true };
    }
    if (this.intakeFieldsPromise && this.intakeFieldsPromiseKey === readinessKey) {
      return this.intakeFieldsPromise;
    }
    const script = path.join(
      plugin.root,
      "skills",
      "investment-mgmt",
      "scripts",
      "ensure-intake-time-fields.js"
    );
    if (!fs.existsSync(script)) {
      throw new Error("当前 domi 插件缺少入库时间迁移组件，请先更新插件。");
    }
    this.intakeFieldsPromiseKey = readinessKey;
    this.intakeFieldsPromise = this.runJson(process.execPath, [script, "ensure"], {
        label: "项目与人脉系统字段初始化",
        queue: "lark",
        timeout: 180000,
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          LARK_CLI_PATH: this.larkCli,
          ...(this.domiConfigPath ? { DOMI_CONFIG_PATH: this.domiConfigPath } : {})
        }
      })
      .then((result) => {
        this.intakeFieldsReadyKey = readinessKey;
        return result;
      })
      .finally(() => {
        if (this.intakeFieldsPromiseKey === readinessKey) {
          this.intakeFieldsPromise = null;
          this.intakeFieldsPromiseKey = "";
        }
      });
    return this.intakeFieldsPromise;
  }

  normalizePlaudBrowser(value) {
    return value === "tabbit" ? "tabbit" : "chrome";
  }

  async runPlaudConnectionCommand(command, requestedBrowser) {
    if (!this.plaudEnabled() && command !== "logout") {
      throw new Error("PLAUD 未启用。请先在 domi 设置的“录音转写”中开启。");
    }
    const { script } = this.plaudPaths();
    const browser = this.normalizePlaudBrowser(
      requestedBrowser || this.configProvider().plaudBrowser
    );
    if (command === "connection") {
      return this.runPlaudWorker("connection");
    }
    return this.runJson(process.execPath, [script, command, browser], {
        timeout: command === "login"
          ? 11 * 60 * 1000
          : 180_000,
        label: command === "login"
          ? "PLAUD 浏览器登录"
          : command === "doctor"
            ? "PLAUD 环境检查"
          : command === "logout"
            ? "PLAUD 本地登录清理"
            : "PLAUD 登录验证",
        queue: "plaud",
        ...(["login", "logout"].includes(command) ? { releasePlaudSession: command } : {}),
        env: this.plaudRuntimeEnv()
      });
  }

  async loginPlaud(request = {}) {
    if (this.plaudReaderPaused()) return { ...classifyPlaudConnectionFailure("PLAUD_WORKFLOW_IN_USE", this.normalizePlaudBrowser(request.browser || this.configProvider().plaudBrowser)), paused: true };
    const browser = this.normalizePlaudBrowser(
      request.browser || this.configProvider().plaudBrowser
    );
    this.invalidatePlaudAccountSnapshot(browser);
    let result;
    try {
      await this.plaudDoctor({ ...request, browser });
      result = await this.runPlaudConnectionCommand("login", browser);
    } catch (error) {
      result = classifyPlaudConnectionFailure(error, browser);
    }
    if (result?.status === "workflow_in_use") return { ...result, paused: true };
    result = {
      ...result,
      browser,
      browserLabel: result?.browserLabel || plaudBrowserLabel(browser),
      status: result?.connected ? "connected" : result?.status || "auth_required",
      checkedAt: result?.checkedAt || Date.now()
    };
    this.plaudRemoteHealth = {
      ok: Boolean(result?.connected),
      status: result.status,
      error: result?.connected ? "" : String(result?.error || ""),
      checkedAt: result.checkedAt,
      ...(Number.isSafeInteger(result.apiStatus) ? { apiStatus: result.apiStatus } : {}),
      ...(Number.isInteger(result.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599 ? { httpStatus: result.httpStatus } : {})
    };
    return { ...result, cacheInvalidated: true, recoveryScope: this.plaudRecoveryScope() };
  }

  async plaudConnection(request = {}) {
    if (this.plaudReaderPaused()) return { ...classifyPlaudConnectionFailure("PLAUD_WORKFLOW_IN_USE", this.normalizePlaudBrowser(request.browser || this.configProvider().plaudBrowser)), paused: true };
    const browser = this.normalizePlaudBrowser(
      request.browser || this.configProvider().plaudBrowser
    );
    try {
      await this.plaudDoctor({ ...request, browser });
      const response = await this.runPlaudConnectionCommand("connection", browser);
      const result = {
        ...response,
        browser,
        browserLabel: response?.browserLabel || plaudBrowserLabel(browser),
        status: response?.connected ? "connected" : response?.status || "auth_required",
        checkedAt: response?.checkedAt || Date.now()
      };
      this.plaudRemoteHealth = {
        ok: Boolean(result?.connected),
        status: result.status,
        error: result?.connected ? "" : String(result?.error || ""),
        checkedAt: result.checkedAt,
        ...(Number.isSafeInteger(result.apiStatus) ? { apiStatus: result.apiStatus } : {}),
        ...(Number.isInteger(result.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599 ? { httpStatus: result.httpStatus } : {})
      };
      return result;
    } catch (error) {
      const result = classifyPlaudConnectionFailure(error, browser);
      if (result.status === "workflow_in_use") return { ...result, paused: true };
      this.plaudRemoteHealth = {
        ok: false,
        status: result.status,
        error: result.error,
        checkedAt: result.checkedAt,
        ...(Number.isSafeInteger(result.apiStatus) ? { apiStatus: result.apiStatus } : {}),
        ...(Number.isInteger(result.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599 ? { httpStatus: result.httpStatus } : {})
      };
      return result;
    }
  }

  async plaudDoctor(request = {}) {
    return this.runPlaudConnectionCommand("doctor", request.browser);
  }

  async disconnectPlaud(request = {}) {
    this.assertPlaudReaderAvailable();
    this.invalidatePlaudAccountSnapshot(request.browser || this.configProvider().plaudBrowser);
    const result = await this.runPlaudConnectionCommand("logout", request.browser);
    this.plaudRemoteHealth = null;
    return { ...result, cacheInvalidated: true, recoveryScope: this.plaudRecoveryScope() };
  }

  normalizePlaudQueueItem(item) {
    const workflow = this.plaudWorkflowFields(item);
    return {
      fileId: String(item?.fileId || ""),
      fileName: String(item?.fileName || "未命名录音"),
      duration: Number(item?.duration) || null,
      createdAt: Number(item?.createdAt) || null,
      editedAt: Number(item?.editedAt) || null,
      hasTranscript: plaudRecordReady(item),
      hasSummary: false,
      processing: !plaudRecordReady(item) && ["generation_submitting", "generating"].includes(item?.stage),
      ...workflow
    };
  }

  plaudWorkflowFields(record) {
    const stage = String(record?.stage || "");
    const ready = plaudRecordReady(record);
    const normalized = normalizePlaudSyncItem(record, {
      source: "recovered", retryableError: isRetryablePlaudReadFailure(record?.error),
      safeError: record?.error ? safePlaudSyncError(record.error) : ""
    });
    const hasOutcome = ready || record?.syncOutcome || plaudStageProtected(record) || (stage !== "uploaded" && PLAUD_RECOVERY_STAGES.has(stage));
    return {
      queueStage: stage,
      transcriptPath: String(record?.transcriptPath || ""),
      error: ready ? "" : String(normalized.error || ""),
      ...(hasOutcome ? { syncOutcome: normalized.outcome, retryable: normalized.retryable,
        errorCode: normalized.errorCode } : {}),
      resumeEligible: plaudRecoveryCandidate(record),
      ...(record?.generationRequestedAt ? { generationRequestedAt: String(record.generationRequestedAt) } : {}),
      ...(record?.generationAcceptedAt ? { generationAcceptedAt: String(record.generationAcceptedAt) } : {})
    };
  }

  loadPlaudWorkflowRecords() {
    try {
      const state = JSON.parse(fs.readFileSync(this.plaudStateFile, "utf8"));
      if (!state?.records || typeof state.records !== "object") return [];
      return Object.values(state.records).filter((item) => item && String(item.fileId || ""));
    } catch {
      return [];
    }
  }

  loadActivePlaudWorkflowRecords() {
    return this.loadPlaudWorkflowRecords()
      .filter((item) => !PLAUD_FINAL_WORKFLOW_STAGES.has(String(item.stage || "")))
      .sort((left, right) => String(left.updatedAt || "").localeCompare(String(right.updatedAt || "")));
  }

  async plaudQueue(request = {}) {
    const requested = typeof request === "number" ? { limit: request } : request || {};
    if (requested.cacheOnly === true) return this.cachedPlaudSnapshot(requested);
    if (this.plaudReaderPaused()) return this.pausedPlaudSnapshot();
    const requestedScope = this.plaudSnapshotScope();
    const cacheKey = this.plaudListCacheKey(requestedScope);
    const limit = Math.min(Math.max(Number(requested.limit) || 50, 1), 100);
    const offset = Math.min(Math.max(Number(requested.offset) || 0, 0), 10_000);
    const fresh = requested.fresh === true;
    if (!this.plaudEnabled()) {
      return {
        ok: false,
        disabled: true,
        syncedAt: Date.now(),
        pendingCount: 0,
        queueCount: 0,
        pageOffset: offset,
        pageSize: limit,
        hasMore: false,
        nextOffset: offset,
        items: [],
        error: ""
      };
    }
    const [remoteResult] = await Promise.allSettled([
      Promise.resolve().then(async () => {
        const { plugin } = this.plaudPaths();
        const result = await this.runPlaudWorker("list", [String(limit), String(offset)], plugin, { deadlineAt: requested.deadlineAt });
        if (result?.ok === false || !Array.isArray(result?.items)
          || result.items.some(item => !item || typeof item.fileId !== "string" || !item.fileId)) {
          throw Object.assign(new Error(result?.error || "PLAUD_READ_FAILED: 本轮录音列表未成功读取。"), {
            code: result?.errorCode || (result?.apiStatus === -3901 ? "PLAUD_AUTH_CONTEXT_MISMATCH" : "PLAUD_READ_FAILED"), stage: result?.errorStage || "list",
            ...(Number.isInteger(result?.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599 ? { httpStatus: result.httpStatus } : {}),
            ...(Number.isSafeInteger(result?.apiStatus) ? { apiStatus: result.apiStatus } : {}),
            ...(result?.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {})
          });
        }
        return result;
      })
    ]);
    if (requestedScope !== this.plaudSnapshotScope()) {
      return this.supersededPlaudSnapshot();
    }
    if (remoteResult.status === "fulfilled") {
      if (this.plaudContextSeenRecords.scope !== requestedScope) this.plaudContextSeenRecords = { scope: requestedScope, items: new Map() };
      // Only successful remote rows prove membership. Unscoped workflow-only
      // rows must never authorize a native context read for a different account.
      for (const item of remoteResult.value.items) this.plaudContextSeenRecords.items.set(item.fileId, item);
    }
    const checkedAt = Date.now();
    let remoteSnapshot = remoteResult.status === "fulfilled"
      ? {
          syncedAt: checkedAt,
          pendingCount: Number(remoteResult.value.pendingCount) || 0,
          pageSize: limit,
          hasMore: Boolean(remoteResult.value.hasMore),
          nextOffset: Number(remoteResult.value.nextOffset) || offset,
          items: remoteResult.value.items || []
        }
      : null;
    let cachedSnapshot = null;
    if (remoteSnapshot && offset === 0) {
      this.stateStore.saveCache(cacheKey, remoteSnapshot);
    } else if (!remoteSnapshot && offset === 0) {
      cachedSnapshot = this.loadPlaudSuccessfulSnapshot(requestedScope);
      if (cachedSnapshot) remoteSnapshot = cachedSnapshot;
    }
    const stale = remoteResult.status === "rejected" && Boolean(cachedSnapshot);
    if (remoteResult.status === "rejected" && plaudFailureStatus(remoteResult.reason) === "workflow_in_use") return this.pausedPlaudSnapshot();
    // One fresh local read avoids an older active-record copy overwriting a
    // completion committed between two separate queue reads.
    const workflowRecords = this.loadPlaudWorkflowRecords();
    const queueItems = workflowRecords.filter((item) => !PLAUD_FINAL_WORKFLOW_STAGES.has(String(item.stage || "")));
    const workflowById = new Map(workflowRecords.map((item) => [String(item.fileId), item]));
    const remoteFailure = remoteResult.status === "rejected"
      ? classifyPlaudConnectionFailure(
          remoteResult.reason,
          this.normalizePlaudBrowser(this.configProvider().plaudBrowser)
        )
      : null;
    this.plaudRemoteHealth = {
      ok: remoteResult.status === "fulfilled",
      status: remoteFailure?.status || "connected",
      error: remoteFailure?.error || "",
      ...(remoteFailure?.httpStatus !== undefined ? { httpStatus: remoteFailure.httpStatus } : {}),
      ...(remoteFailure?.apiStatus !== undefined ? { apiStatus: remoteFailure.apiStatus } : {}),
      checkedAt
    };
    const mergeWorkflowState = (sourceItems, includeWorkflowOnly) => {
      const activeQueueById = new Map(queueItems.map((item) => [String(item.fileId), item]));
      const merged = (sourceItems || []).map((item) => {
        const fileId = String(item.fileId);
        const queued = workflowById.get(fileId);
        activeQueueById.delete(fileId);
        return {
          ...item,
          hasTranscript: Boolean(item.hasTranscript) || plaudRecordReady(queued),
          processing: plaudRecordReady(queued) ? false : Boolean(item.processing),
          ...this.plaudWorkflowFields(queued)
        };
      });
      if (includeWorkflowOnly) {
        for (const queued of activeQueueById.values()) {
          if (plaudRecordingUnavailable(queued) && !plaudRecordReady(queued)) continue;
          merged.push(this.normalizePlaudQueueItem(queued));
        }
      }
      merged.sort(comparePlaudItems);
      return merged;
    };
    // After an account action, unscoped workflow-only rows cannot prove
    // membership in the new account. Matching remote IDs remain enriched.
    const items = remoteResult.status === "fulfilled" || stale
      ? mergeWorkflowState(remoteSnapshot?.items || [], remoteResult.status === "fulfilled" && offset === 0 && !this.plaudAccountEpoch())
      : [];
    const remoteError = remoteFailure?.error || "";
    const warning = stale
      ? `${remoteError || "PLAUD 暂时无法刷新。"}${items.length ? " 已显示上次成功读取的录音列表。" : ""}`
      : "";
    const remoteStatus = remoteFailure?.status || "connected";
    const retryable = Boolean(remoteFailure && isRetryablePlaudReadFailure(remoteResult.reason));
    const failureDetails = remoteFailure ? {
      errorCode: remoteFailure.errorCode, errorStage: remoteFailure.errorStage || "list",
      ...(remoteFailure.networkErrorCode ? { networkErrorCode: remoteFailure.networkErrorCode } : {}),
      ...(remoteFailure.sessionProbe ? { sessionProbe: remoteFailure.sessionProbe } : {}),
      ...(remoteFailure.httpStatus !== undefined ? { httpStatus: remoteFailure.httpStatus } : {}),
      ...(remoteFailure.apiStatus !== undefined ? { apiStatus: remoteFailure.apiStatus } : {}),
      ...(remoteFailure.retryAfterMs !== undefined ? { retryAfterMs: remoteFailure.retryAfterMs, retryAt: remoteFailure.retryAt } : {})
    } : {};
    const lastSuccessfulSnapshot = fresh && stale
      ? {
          ok: true,
          stale: true,
          syncedAt: Number(cachedSnapshot?.syncedAt) || 0,
          lastSuccessfulAt: Number(cachedSnapshot?.syncedAt) || undefined,
          pendingCount: Number(cachedSnapshot?.pendingCount) || 0,
          queueCount: queueItems.length,
          pageOffset: 0,
          pageSize: Number(cachedSnapshot?.pageSize) || limit,
          hasMore: false,
          nextOffset: 0,
          items: mergeWorkflowState(cachedSnapshot?.items || [], false),
          remoteStatus,
          retryable,
          ...failureDetails,
          warning,
          error: ""
        }
      : undefined;
    const result = {
      ok: remoteResult.status === "fulfilled" || (!fresh && stale),
      stale,
      cached: stale,
      cacheVerified: stale,
      cacheInvalidated: remoteResult.status === "rejected" && offset === 0 && !cachedSnapshot && Boolean(this.plaudAccountEpoch()),
      checkedAt,
      syncedAt: remoteResult.status === "fulfilled"
        ? Number(remoteSnapshot?.syncedAt) || checkedAt
        : Number(cachedSnapshot?.syncedAt) || 0,
      lastSuccessfulAt: Number(remoteSnapshot?.syncedAt || cachedSnapshot?.syncedAt) || undefined,
      pendingCount: Number(remoteSnapshot?.pendingCount) || 0,
      queueCount: queueItems.length,
      pageOffset: offset,
      pageSize: limit,
      hasMore: !stale && remoteResult.status === "fulfilled" && Boolean(remoteSnapshot?.hasMore),
      nextOffset: !stale && remoteResult.status === "fulfilled"
        ? Number(remoteSnapshot?.nextOffset) || offset
        : offset,
      items,
      remoteStatus,
      retryable,
      ...failureDetails,
      recoveryScope: this.plaudRecoveryScope(),
      ...(lastSuccessfulSnapshot ? { lastSuccessfulSnapshot } : {}),
      warning,
      error: remoteResult.status === "fulfilled" || (!fresh && stale) ? "" : remoteError
    };
    if (result.ok && !result.stale && offset === 0 && requestedScope === this.plaudSnapshotScope()) {
      this.plaudVerifiedSnapshot = { scope: requestedScope, snapshot: result };
    }
    return result;
  }

  async plaudQueueForSync() {
    // The worker owns read recovery and the vendor owns credential recovery.
    // Restarting the worker after either budget is exhausted only repeats the
    // same probes, delaying the click and extending outages/rate limits.
    return this.plaudQueue({ deadlineAt: Date.now() + 90_000 });
  }

  syncPlaud(request = {}) {
    return this.startPlaudSync(false, request);
  }

  resumePlaudTranscripts() {
    return this.startPlaudSync(true);
  }

  startPlaudSync(resumeOnly, request = {}) {
    const recoveryScope = this.plaudRecoveryScope();
    if (request.expectedRecoveryScope && request.expectedRecoveryScope !== recoveryScope) {
      return Promise.resolve({ ok: false, superseded: true, preflight: true, submissionStarted: false,
        recoveryScope, error: "PLAUD 登录或连接已变化，已取消旧连接的待续接同步。" });
    }
    if (this.plaudSyncPromise) {
      // A user sync must still submit new work after a read-only recovery ends.
      if (!resumeOnly && this.plaudSyncResumeOnly) {
        return this.plaudSyncPromise.then(() => this.startPlaudSync(false, request));
      }
      return this.plaudSyncPromise;
    }
    if (this.plaudReaderPaused()) return Promise.resolve({ ...this.pausedPlaudSync(), preflight: true,
      submissionStarted: false, retryable: true, errorCode: "PLAUD_WORKFLOW_IN_USE", recoveryScope,
      retryAfterMs: 5_000, retryAt: Date.now() + 5_000 });
    this.plaudSyncResumeOnly = resumeOnly;
    const pending = this.plaudDrainContext.run({ scope: this.plaudSnapshotScope(), recoveryScope }, () => this.performPlaudSync(resumeOnly)).finally(() => {
      if (this.plaudSyncPromise === pending) this.plaudSyncPromise = null;
    });
    this.plaudSyncPromise = pending;
    return pending;
  }

  normalizePlaudSyncResult(item, source) {
    return normalizePlaudSyncItem(item, {
      source,
      retryableError: isRetryablePlaudReadFailure(item?.error),
      safeError: item?.error ? safePlaudSyncError(item.error) : ""
    });
  }

  async withPlaudReadRecovery(operation) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!this.plaudEnabled() || this.plaudShuttingDown) throw new Error("PLAUD 已停用或 domi 正在退出，已保留现有任务。");
      try { return await operation(); }
      catch (error) {
        if (attempt === 2 || plaudErrorDetails(error).code === "PLAUD_SESSION_PROBE_INCOMPLETE"
          || !PLAUD_SYNC_PREFLIGHT_RECOVERY_STATUSES.has(plaudFailureStatus(error))) throw error;
        await this.sleep(attempt === 0 ? 500 : 1500);
      }
    }
  }

  async storePlaudRecovery(fileId, patch) {
    return this.mutatePlaudQueue((state) => {
      const current = state.records?.[fileId];
      if (!current || plaudRecordReady(current) || plaudStageProtected(current)) return false;
      // Merge into the record under its existing lock. In particular, retain
      // generation submission/acceptance receipts and all later workflow data.
      state.records[fileId] = { ...current, ...patch,
        syncCheckedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      return true;
    });
  }

  async recoverPlaudWithLegacyPlugin(records, outputDir) {
    const results = [];
    // Old runtimes have no bounded batch recovery. One oldest pending ID per
    // round keeps the profile responsive; the worker owns its read retries.
    const selected = [...records].sort((a, b) => String(a.syncCheckedAt || "").localeCompare(String(b.syncCheckedAt || ""))).slice(0, 1);
    for (const candidate of selected) {
      const latest = this.loadPlaudWorkflowRecords().find(item => item.fileId === candidate.fileId) || candidate;
      if (plaudRecordReady(latest) || plaudStageProtected(latest)) {
        results.push(this.normalizePlaudSyncResult({ ...latest, ok: true }, "recovered"));
        continue;
      }
      let result;
      try {
        const downloaded = await this.runPlaudWorker("download", [candidate.fileId, outputDir], undefined, { timeoutMs: 30_000 });
        if (!readablePlaudTranscript(downloaded.transcriptPath)) throw new Error("PLAUD_TRANSCRIPT_ARTIFACT_MISSING: 下载未返回可读取的文字稿文件。");
        result = this.normalizePlaudSyncResult({ ...downloaded, stage: "transcript_ready", outcome: "ready" }, "recovered");
        await this.storePlaudRecovery(candidate.fileId, {
          ...downloaded, stage: "transcript_ready", syncOutcome: "ready", retryable: false, errorCode: "", error: ""
        });
      } catch (error) {
        result = this.normalizePlaudSyncResult({ ...latest, ok: false, outcome: undefined,
          syncOutcome: undefined, retryable: undefined, errorCode: undefined,
          error: String(error?.message || error) }, "recovered");
        await this.storePlaudRecovery(candidate.fileId, {
          syncOutcome: result.outcome, retryable: result.retryable,
          errorCode: result.errorCode, error: result.error
        }).catch(() => undefined);
      }
      // Another workflow may have committed a later stage while a read failed.
      const refreshed = this.loadPlaudWorkflowRecords().find(item => item.fileId === candidate.fileId);
      results.push(plaudRecordReady(refreshed) || plaudStageProtected(refreshed)
        ? this.normalizePlaudSyncResult({ ...refreshed, ok: true }, "recovered") : result);
    }
    return results;
  }

  retainPlaudSyncSnapshot(snapshot, previous, results) {
    const fresh = snapshot?.ok && !snapshot.stale;
    const base = fresh ? snapshot : snapshot?.lastSuccessfulSnapshot || (snapshot?.items?.length ? snapshot : previous) || {};
    const byId = new Map((base.items || []).map(item => [item.fileId, item]));
    const records = this.loadPlaudWorkflowRecords();
    for (const record of records) {
      if (!byId.has(record.fileId) && !plaudRecoveryCandidate(record) && !results.some(item => item.fileId === record.fileId)) continue;
      const remote = byId.get(record.fileId) || this.normalizePlaudQueueItem(record);
      byId.set(record.fileId, { ...remote, ...this.plaudWorkflowFields(record),
        hasTranscript: Boolean(remote.hasTranscript) || plaudRecordReady(record),
        processing: plaudRecordReady(record) ? false : remote.processing });
    }
    for (const result of results) {
      const existing = byId.get(result.fileId);
      if (existing && plaudRecordReady(existing)) continue;
      byId.set(result.fileId, {
        ...(existing || { fileId: result.fileId, fileName: result.fileName || "未命名录音" }),
        queueStage: result.stage || existing?.queueStage || "",
        ...(result.transcriptPath ? { transcriptPath: result.transcriptPath } : {}),
        hasTranscript: result.outcome === "ready" || Boolean(existing?.hasTranscript),
        processing: result.outcome === "ready" ? false : Boolean(existing?.processing),
        syncOutcome: result.outcome, retryable: result.retryable, errorCode: result.errorCode,
        error: result.error, resumeEligible: plaudRecoveryCandidate({ ...existing, ...result, syncOutcome: result.outcome })
      });
    }
    return { ...base, ok: fresh || byId.size > 0, stale: !fresh,
      syncedAt: base.syncedAt || Date.now(), pendingCount: base.pendingCount || 0,
      queueCount: records.filter(item => !PLAUD_FINAL_WORKFLOW_STAGES.has(item.stage)).length,
      items: [...byId.values()].sort(comparePlaudItems),
      ...(fresh ? {} : { hasMore: false, nextOffset: 0,
        remoteStatus: snapshot?.remoteStatus || "unknown", retryable: snapshot?.retryable === true,
        ...(snapshot?.retryAt ? { retryAt: snapshot.retryAt, retryAfterMs: snapshot.retryAfterMs,
          errorCode: snapshot.errorCode, errorStage: snapshot.errorStage } : {}),
        warning: snapshot?.warning || "本轮列表刷新未完成，已保留提交状态和已下载成果。" }) };
  }

  async plaudSupportsRecovery(script) {
    let fingerprint;
    try {
      const stat = fs.statSync(script);
      fingerprint = `${path.resolve(script)}:${stat.mtimeMs}:${stat.size}`;
    } catch { return false; }
    if (this.plaudCapabilitiesCache?.fingerprint === fingerprint) return this.plaudCapabilitiesCache.supported;
    let supported = false;
    try {
      // This protocol command is local only; no browser Profile is acquired.
      const value = await this.runJson(process.execPath, [script, "capabilities"], {
        timeout: 10_000, requirePlaudEnabled: true, env: this.plaudRuntimeEnv()
      });
      supported = value?.schema === "domi.plaud-sync.v1"
        && Array.isArray(value.commands) && value.commands.includes("sync-pending")
        && value.commands.includes("recover-pending")
        && Array.isArray(value.outcomes)
        && ["ready", "waiting", "retryable", "failed"].every(outcome => value.outcomes.includes(outcome));
    } catch { /* Older plugins have no capabilities command. Keep recovery read-only. */ }
    this.plaudCapabilitiesCache = { fingerprint, supported };
    return supported;
  }

  async performPlaudSync(resumeOnly) {
    const requestedScope = this.plaudSnapshotScope();
    const requestedRecoveryScope = this.plaudDrainContext.getStore()?.recoveryScope || this.plaudRecoveryScope();
    const empty = () => ({ ...summarizePlaudSync([]), manifestPath: "", resumePendingCount: 0, error: "" });
    const superseded = () => ({ ...empty(), superseded: true, snapshot: this.supersededPlaudSnapshot() });
    if (!this.plaudEnabled() || this.plaudShuttingDown) {
      return { ...empty(), ok: false, status: "failed", disabled: true, error: "PLAUD 已停用或 domi 正在退出。" };
    }
    const baseline = this.loadPlaudWorkflowRecords();
    const localPending = baseline.filter(plaudRecoveryCandidate);
    // Startup discovery must not open a browser when there is nothing to resume.
    if (resumeOnly && !localPending.length) return empty();
    let current;
    if (!resumeOnly) {
      try { current = await this.plaudQueueForSync(); }
      catch (error) {
        const failure = classifyPlaudConnectionFailure(error, this.normalizePlaudBrowser(this.configProvider().plaudBrowser));
        current = { ...failure, remoteStatus: failure.status, retryable: isRetryablePlaudReadFailure(error) };
      }
      if (current?.superseded || requestedScope !== this.plaudSnapshotScope() || requestedRecoveryScope !== this.plaudRecoveryScope()) return superseded();
      if (!current.ok || current.stale) return {
        ...empty(), ok: false, status: "failed", snapshot: current,
        resumePendingCount: localPending.length,
        preflight: true, submissionStarted: false, retryable: current.retryable === true,
        recoveryScope: requestedRecoveryScope, errorCode: current.errorCode || "PLAUD_READ_FAILED",
        errorStage: current.errorStage || "list",
        ...(current.networkErrorCode ? { networkErrorCode: current.networkErrorCode } : {}),
        ...(current.sessionProbe ? { sessionProbe: current.sessionProbe } : {}),
        ...(current.httpStatus !== undefined ? { httpStatus: current.httpStatus } : {}),
        ...(current.apiStatus !== undefined ? { apiStatus: current.apiStatus } : {}),
        ...(current.retryAfterMs !== undefined ? { retryAfterMs: current.retryAfterMs, retryAt: current.retryAt } : {}),
        error: current.error || current.warning || (current.remoteStatus === "auth_required"
          ? "PLAUD 登录已失效，请在设置中重新登录并验证。"
          : "PLAUD 本轮远端读取未完成，未提交新的生成请求；已保留上次列表，请稍后重试。")
      };
    }
    const { script } = this.plaudPaths();
    const supportsRecovery = await this.plaudSupportsRecovery(script);
    if (requestedScope !== this.plaudSnapshotScope() || requestedRecoveryScope !== this.plaudRecoveryScope()) return superseded();
    const outputDir = path.join(this.plaudOutputDir, new Date().toISOString().replace(/[:.]/g, "-"));
    let results = [];
    let manifestPath = "";
    let operationError = "";
    let discovery;
    let safeDiscoveryContinuation;
    let readCooldown;
    const rememberRateLimit = (value = {}) => {
      const details = plaudErrorDetails({ code: value.errorCode || value.code,
        message: value.error || value.message, status: value.httpStatus || value.status, retryAfterMs: value.retryAfterMs });
      if (details.code !== "PLAUD_RATE_LIMITED" && details.httpStatus !== 429) return;
      const checkedAt = Date.now();
      const retryAfterMs = Math.max(30_000, details.retryAfterMs || 0);
      const retryAt = Math.max(checkedAt + retryAfterMs, Number.isFinite(value.retryAt) ? value.retryAt : 0);
      if (!readCooldown || retryAt > readCooldown.retryAt) readCooldown = {
        errorCode: "PLAUD_RATE_LIMITED", errorStage: "list", retryAfterMs, retryAt
      };
    };
    try {
      if (supportsRecovery) {
        const previouslyFailed = new Set(baseline.filter(item => item.errorCode === "PLAUD_GENERATION_REJECTED" || plaudRecordingUnavailable(item)).map(item => item.fileId));
        const visibleRecoverable = resumeOnly ? 0 : (current.items || []).filter(item => previouslyFailed.has(item.fileId)).length;
        const count = Math.min(100, Math.max(Number(current?.pendingCount) || 0, localPending.length, visibleRecoverable, 1));
        if (resumeOnly || current.pendingCount > 0 || localPending.length || visibleRecoverable) {
          const execute = () => this.runJson(process.execPath, [script,
            resumeOnly ? "recover-pending" : "sync-pending", String(count), outputDir,
            resumeOnly ? "20" : "900", resumeOnly ? "3" : "8"], {
            timeout: resumeOnly ? 60_000 : 930_000, queue: "plaud", requirePlaudEnabled: true,
            acceptPlaudSyncResults: true,
            releasePlaudSession: resumeOnly ? "resume-transcripts" : "sync-workflow", env: this.plaudRuntimeEnv()
          });
          // Whole sync-pending is never retried: it may already have sent POST.
          const response = resumeOnly ? await this.withPlaudReadRecovery(execute) : await execute();
          if (!Array.isArray(response.results)) throw new Error("PLAUD 同步结果不完整，已保留队列，请更新插件后重试。");
          rememberRateLimit(response);
          if (response.discovery) rememberRateLimit(response.discovery);
          response.results.forEach(rememberRateLimit);
          if (response.ok === false) operationError = safePlaudSyncError(response.error || "PLAUD 同步未完成，已保留现有任务和成果。");
          if (response.discovery?.complete === false) {
            discovery = { complete: false, errorCode: plaudErrorDetails({ code: response.discovery.errorCode }).code,
              retryable: response.discovery.retryable === true,
              error: safePlaudSyncError(response.discovery.error || "PLAUD 本轮新录音发现未完成，已保留现有任务。") };
            operationError = discovery.error;
            // Only a complete, explicit no-POST receipt permits continuing the
            // user's intent. Missing fields and thrown/uncertain results do not.
            if (!resumeOnly && response.submissionStarted === false && response.submitted === 0) {
              const failure = classifyPlaudConnectionFailure(Object.assign(new Error(discovery.error), {
                code: discovery.errorCode, stage: "list", retryAfterMs: response.discovery.retryAfterMs ?? response.retryAfterMs
              }), this.normalizePlaudBrowser(this.configProvider().plaudBrowser));
              safeDiscoveryContinuation = { preflight: true, submissionStarted: false, recoveryScope: requestedRecoveryScope,
                retryable: discovery.retryable && isRetryablePlaudReadFailure({ code: discovery.errorCode }),
                errorCode: discovery.errorCode, errorStage: "list",
                ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs, retryAt: failure.retryAt } : {}) };
            }
          }
          results = response.results.map(item => this.normalizePlaudSyncResult(item,
            resumeOnly || baseline.some(record => record.fileId === item.fileId) ? "recovered" : "generated"));
          manifestPath = response.manifestPath || "";
        }
      } else {
        const candidates = new Map(localPending.map(item => [item.fileId, item]));
        for (const item of current?.items || []) {
          if (item.hasTranscript && item.queueStage && !plaudRecordReady(item) && !plaudStageProtected(item)) {
            candidates.set(item.fileId, { ...item, stage: item.queueStage });
          }
        }
        results = await this.recoverPlaudWithLegacyPlugin([...candidates.values()], outputDir);
        if (!resumeOnly && current.pendingCount > 0) {
          // Older batch commands cannot reliably exclude previous submissions,
          // including inaccessible IDs outside the visible page. Never POST.
          operationError = "旧版 PLAUD 插件不支持安全续接；已恢复可读成果，请更新插件后再生成其余录音。";
        }
      }
    } catch (error) { rememberRateLimit(error); operationError = safePlaudSyncError(error); }

    if (requestedScope !== this.plaudSnapshotScope() || requestedRecoveryScope !== this.plaudRecoveryScope()) return superseded();
    results.forEach(rememberRateLimit);
    let snapshot;
    if (readCooldown?.retryAt > Date.now()) {
      // A final cosmetic list refresh is still a remote read. Respect the
      // longest vendor cooldown, including one returned by an individual ID.
      const cached = current || (this.plaudVerifiedSnapshot?.scope === requestedScope ? this.plaudVerifiedSnapshot.snapshot : null);
      snapshot = { ...(cached || {}), ok: false, stale: true, items: cached?.items || [],
        remoteStatus: "rate_limited", retryable: true, ...readCooldown,
        warning: "PLAUD 服务暂时限流，已保留列表和已下载成果，将在等待时间结束后继续读取。",
        error: "PLAUD_RATE_LIMITED: PLAUD 服务暂时限流，等待时间结束前不会再次读取。" };
      if (safeDiscoveryContinuation) safeDiscoveryContinuation = { ...safeDiscoveryContinuation, ...readCooldown };
    } else {
      try { snapshot = await this.plaudQueueForSync(); }
      catch (error) { snapshot = { ok: false, error: safePlaudSyncError(error) }; }
    }
    if (snapshot?.superseded || requestedScope !== this.plaudSnapshotScope() || requestedRecoveryScope !== this.plaudRecoveryScope()) return superseded();
    // Read local commits after the final remote read: a download may complete
    // during that read, even if the CLI itself lost its response.
    const latest = this.loadPlaudWorkflowRecords();
    const latestById = new Map(latest.map(item => [item.fileId, item]));
    const seen = new Set(results.map(item => item.fileId));
    results = results.map(item => plaudRecordReady(latestById.get(item.fileId)) || plaudStageProtected(latestById.get(item.fileId))
      ? this.normalizePlaudSyncResult({ ...latestById.get(item.fileId), ok: true, source: item.source }, item.source)
      : this.normalizePlaudSyncResult(item, item.source));
    for (const record of latest) {
      if (seen.has(record.fileId)) continue;
      const writtenHere = record.transcriptPath && path.resolve(record.transcriptPath).startsWith(`${path.resolve(outputDir)}${path.sep}`);
      if (localPending.some(item => item.fileId === record.fileId) || writtenHere
        || (plaudRecoveryCandidate(record) && !baseline.some(item => item.fileId === record.fileId))) {
        results.push(this.normalizePlaudSyncResult({ ...record,
          ...(operationError && !plaudRecordReady(record) ? { error: operationError } : {}) }, "recovered"));
      }
    }
    const listRefreshFailed = !snapshot?.ok || snapshot.stale === true;
    const summary = summarizePlaudSync(results, { listRefreshFailed, operationFailed: Boolean(operationError) });
    const retained = this.retainPlaudSyncSnapshot(snapshot, current, summary.results);
    return { ...summary, manifestPath, snapshot: retained, ...(discovery ? { discovery } : {}), ...safeDiscoveryContinuation,
      resumePendingCount: this.loadPlaudWorkflowRecords().filter(plaudRecoveryCandidate).length,
      warning: operationError || (listRefreshFailed ? retained.warning : ""),
      error: operationError || (listRefreshFailed ? safePlaudSyncError(snapshot.error || snapshot.warning || "PLAUD 列表暂时不可用。") : "") };
  }

  async mutatePlaudQueue(mutator, { createIfMissing = false } = {}) {
    const statePath = this.plaudStateFile;
    const stateDir = path.dirname(statePath);
    const lockPath = path.join(stateDir, "plaud-workflow.lock");
    if (!createIfMissing && !fs.existsSync(statePath)) return false;
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    let lockHandle;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        lockHandle = fs.openSync(lockPath, "wx", 0o600);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        try {
          if (Date.now() - fs.statSync(lockPath).mtimeMs > 120000) fs.rmSync(lockPath, { force: true });
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    if (lockHandle === undefined) throw new Error("等待 PLAUD 队列写入锁超时。 ");
    try {
      const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { version: 1, records: {} };
      if (!mutator(state)) return false;
      const temporaryPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporaryPath, statePath);
      return true;
    } finally {
      try { fs.closeSync(lockHandle); } catch {}
      fs.rmSync(lockPath, { force: true });
    }
  }

  async updatePlaudQueueTitle(fileId, fileName) {
    return this.mutatePlaudQueue((state) => {
      if (!state.records?.[fileId]) return false;
      state.records[fileId] = {
        ...state.records[fileId],
        fileName,
        updatedAt: new Date().toISOString()
      };
      return true;
    });
  }

  async removePlaudQueueItem(fileId) {
    return this.mutatePlaudQueue((state) => {
      if (!state.records?.[fileId]) return false;
      delete state.records[fileId];
      return true;
    });
  }

  updatePlaudListAfterMutation(scope, fileId, fileName) {
    const cached = this.loadPlaudSuccessfulSnapshot(scope);
    if (cached) {
      const match = cached.items.find(item => item.fileId === fileId);
      if (match) {
        const items = fileName ? cached.items.map(item => item === match ? { ...item, fileName } : item)
          : cached.items.filter(item => item !== match);
        const removedPending = !fileName && !match.hasTranscript && !match.hasSummary ? 1 : 0;
        this.stateStore.saveCache(this.plaudListCacheKey(scope), { ...cached, items,
          pendingCount: Math.max(0, (cached.pendingCount || 0) - removedPending),
          nextOffset: fileName ? cached.nextOffset : Math.max(0, (cached.nextOffset ?? cached.items.length) - 1) });
      }
    }
    if (this.plaudVerifiedSnapshot?.scope === scope) this.plaudVerifiedSnapshot = null;
    if (this.plaudContextSeenRecords.scope === scope) {
      const row = this.plaudContextSeenRecords.items.get(fileId);
      if (!fileName) this.plaudContextSeenRecords.items.delete(fileId);
      else if (row) this.plaudContextSeenRecords.items.set(fileId, { ...row, fileName });
    }
  }

  async renamePlaud(request = {}) {
    if (!this.plaudEnabled()) {
      return { ok: false, error: "PLAUD 未启用。请先在 domi 设置的“录音转写”中开启。" };
    }
    const fileId = String(request.fileId || "").trim();
    const fileName = String(request.fileName || "").trim();
    const scope = this.plaudSnapshotScope();
    const result = await this.runPlaudWorker("rename", [fileId, fileName], undefined, { expectedScope: scope });
    this.updatePlaudListAfterMutation(scope, fileId, result.fileName);
    await this.updatePlaudQueueTitle(fileId, result.fileName);
    return { ok: true, fileId, fileName: result.fileName };
  }

  async deletePlaud(request = {}) {
    if (!this.plaudEnabled()) {
      return { ok: false, error: "PLAUD 未启用。请先在 domi 设置的“录音转写”中开启。" };
    }
    const fileId = String(request.fileId || "").trim();
    const scope = this.plaudSnapshotScope();
    const result = await this.runPlaudWorker("trash", [fileId], undefined, { expectedScope: scope });
    this.updatePlaudListAfterMutation(scope, fileId);
    await this.removePlaudQueueItem(fileId);
    return { ok: true, fileId: result.fileId || fileId, trashed: true };
  }

  async lark(args, options = {}) {
    return this.runJson(this.larkCli, [...args, "--as", "user"], {
      label: options.label || "飞书数据读取",
      queue: "lark",
      ...options
    });
  }

  async withFeishuReadRetry(operation) {
    let lastError;
    for (let attempt = 0; attempt <= FEISHU_READ_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (
          attempt >= FEISHU_READ_RETRY_DELAYS_MS.length
          || !isRetryableFeishuReadError(error)
        ) {
          throw error;
        }
        await this.sleep(FEISHU_READ_RETRY_DELAYS_MS[attempt]);
      }
    }
    throw lastError;
  }

  async larkStatus({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.larkStatusCache.value && this.larkStatusCache.expiresAt > now) {
      return this.larkStatusCache.value;
    }
    if (this.larkStatusCache.inFlight) return this.larkStatusCache.inFlight;

    this.larkStatusCache.inFlight = (async () => {
      let result;
      try {
        const auth = await this.withFeishuReadRetry(() =>
          this.runJson(
            this.larkCli,
            ["auth", "status", "--json", "--verify"],
            { label: "飞书登录检查", queue: "lark" }
          )
        );
        result = {
          ok: Boolean(auth?.verified),
          cliPath: this.larkCli,
          userName: auth?.identities?.user?.userName || "",
          appName: auth?.identities?.bot?.appName || "",
          tokenStatus: auth?.identities?.user?.tokenStatus || "",
          error: ""
        };
      } catch (error) {
        result = {
          ok: false,
          cliPath: this.larkCli,
          userName: "",
          appName: "",
          tokenStatus: "",
          error: error instanceof Error ? error.message : String(error)
        };
      }
      this.larkStatusCache.value = result;
      this.larkStatusCache.expiresAt = Date.now() + (result.ok ? 60_000 : 10_000);
      return result;
    })().finally(() => {
      this.larkStatusCache.inFlight = null;
    });

    return this.larkStatusCache.inFlight;
  }

  feishuSetupConfigured(settings = this.configProvider()) {
    return [
      settings.projectBaseToken,
      settings.projectTableId,
      settings.peopleBaseToken,
      settings.peopleTableId,
      settings.radarBaseToken,
      settings.radarTableId,
      settings.wikiSpaceId
    ].every((value) => Boolean(String(value || "").trim()));
  }

  async feishuSetupStatus(options = {}) {
    const cliAvailable = Boolean(this.larkCli && fs.existsSync(this.larkCli));
    const health = cliAvailable
      ? await this.larkStatus({ force: options.force === true })
      : { ok: false, userName: "", tokenStatus: "" };
    return {
      ok: cliAvailable,
      connected: Boolean(health?.ok),
      configured: this.feishuSetupConfigured(),
      cliAvailable,
      userName: health?.userName || "",
      tokenStatus: health?.tokenStatus || "",
      resources: {
        baseName: FEISHU_SETUP_BASE_NAME,
        wikiName: FEISHU_SETUP_WIKI_NAME,
        projectTableName: FEISHU_SETUP_TABLES.project.name,
        peopleTableName: FEISHU_SETUP_TABLES.people.name,
        radarTableName: FEISHU_SETUP_TABLES.radar.name
      },
      error: cliAvailable
        ? health?.ok
          ? ""
          : isLarkCliNotConfiguredError(health?.error)
            ? larkCliNotConfiguredMessage()
            : "飞书尚未授权，或当前登录已过期。"
        : "未找到 domi 内置的飞书连接组件。"
    };
  }

  async startFeishuAppConfiguration() {
    const current = this.feishuAppConfiguration;
    if (current) {
      if (!current.settled) {
        if (current.publicResult) return current.publicResult;
        return new Promise((resolve) => current.startWaiters.push(resolve));
      }
      this.feishuAppConfiguration = null;
      if (current.ok) return { ok: true, completed: true };
      return {
        ok: false,
        error: current.error
          || "首次飞书应用初始化未完成，请重试；如果企业策略禁止创建自建应用，请联系飞书管理员开通权限。"
      };
    }

    return new Promise((resolve) => {
      let startResolved = false;
      let state = null;
      const resolveStart = (value) => {
        if (startResolved) return;
        startResolved = true;
        resolve(value);
        for (const waiter of state?.startWaiters.splice(0) || []) waiter(value);
      };
      let child;
      try {
        child = this.execFileFactory(
          this.larkCli,
          ["config", "init", "--new", "--lang", "zh_cn"],
          {
            cwd: os.homedir(),
            windowsHide: true,
            env: {
              ...process.env,
              LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
              LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1"
            }
          }
        );
      } catch {
        resolveStart({
          ok: false,
          error: "无法启动首次飞书应用初始化，请重启 domi 后重试。"
        });
        return;
      }

      state = {
        child,
        output: "",
        settled: false,
        ok: false,
        error: "",
        publicResult: null,
        startWaiters: [],
        urlTimer: null,
        lifetimeTimer: null
      };
      this.feishuAppConfiguration = state;

      const finish = (code, signal) => {
        if (state.settled) return;
        state.settled = true;
        clearTimeout(state.urlTimer);
        clearTimeout(state.lifetimeTimer);
        state.ok = code === 0;
        if (!state.ok && !state.error) {
          state.error = signal
            ? "首次飞书应用初始化已取消，请重新连接。"
            : "首次飞书应用初始化未完成，请重试；如果企业策略禁止创建自建应用，请联系飞书管理员开通权限。";
        }
        if (!startResolved) {
          resolveStart(state.ok
            ? { ok: true, completed: true }
            : { ok: false, error: state.error });
        }
      };

      const appendOutput = (chunk) => {
        if (state.publicResult) return;
        state.output = `${state.output}${String(chunk || "")}`.slice(-64 * 1024);
        const verificationUrl = feishuConfigurationVerificationUrl(state.output);
        if (!verificationUrl) return;
        state.publicResult = {
          ok: true,
          flow: "configuration",
          verificationUrl,
          expiresAt: Date.now() + 15 * 60 * 1000
        };
        clearTimeout(state.urlTimer);
        resolveStart(state.publicResult);
      };

      child.stdout?.on?.("data", appendOutput);
      child.stderr?.on?.("data", appendOutput);
      child.once?.("error", () => {
        state.error = "无法启动首次飞书应用初始化，请重启 domi 后重试。";
      });
      child.once?.("close", finish);
      child.stdin?.end?.();

      state.urlTimer = setTimeout(() => {
        if (state.publicResult || state.settled) return;
        state.error = "首次飞书应用初始化没有返回登录页面，请检查网络后重试。";
        child.kill?.("SIGTERM");
      }, 30_000);
      state.urlTimer.unref?.();
      state.lifetimeTimer = setTimeout(() => {
        if (state.settled) return;
        state.error = "首次飞书应用初始化已超时，请重新连接。";
        child.kill?.("SIGTERM");
      }, 15 * 60 * 1000);
      state.lifetimeTimer.unref?.();
    });
  }

  async startFeishuSetupAuth() {
    if (!this.larkCli || !fs.existsSync(this.larkCli)) {
      return { ok: false, error: "未找到 domi 内置的飞书连接组件。" };
    }
    if (this.feishuAppConfiguration) {
      const configuration = await this.startFeishuAppConfiguration();
      if (!configuration.completed) return configuration;
    }
    try {
      const response = await this.runJson(this.larkCli, [
        "auth",
        "login",
        ...FEISHU_EXTERNAL_SERVICE_DOMAINS.flatMap((domain) => ["--domain", domain]),
        "--no-wait",
        "--json"
      ], {
        label: "飞书授权启动",
        queue: "lark",
        timeout: 60000
      });
      const objects = nestedFeishuSetupObjects(larkResponseData(response));
      const read = (...keys) => {
        for (const object of objects) {
          const value = keys.map((key) => object?.[key]).find((item) => item !== undefined && item !== null);
          if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
        }
        return "";
      };
      const verificationUrl = read("verification_url", "verificationUrl", "verification_uri_complete", "verificationUriComplete");
      const deviceCode = read("device_code", "deviceCode");
      const userCode = read("user_code", "userCode");
      const expiresIn = Number(read("expires_in", "expiresIn")) || 600;
      if (!/^https:\/\//i.test(verificationUrl) || !deviceCode) {
        return { ok: false, error: "飞书授权服务未返回可用的登录链接，请重试。" };
      }
      this.larkStatusCache.value = null;
      this.larkStatusCache.expiresAt = 0;
      return {
        ok: true,
        flow: "authorization",
        verificationUrl,
        userCode,
        deviceCode,
        expiresAt: Date.now() + Math.max(60, expiresIn) * 1000
      };
    } catch (error) {
      if (isLarkCliNotConfiguredError(error)) {
        const configuration = await this.startFeishuAppConfiguration();
        if (configuration.completed) return this.startFeishuSetupAuth();
        return configuration;
      }
      return { ok: false, error: "无法启动飞书授权。请检查网络后重试。" };
    }
  }

  async completeFeishuSetupAuth(request = {}) {
    const deviceCode = String(request.deviceCode || "").trim();
    if (!deviceCode) {
      return {
        ok: false,
        connected: false,
        configured: this.feishuSetupConfigured(),
        cliAvailable: Boolean(this.larkCli),
        userName: "",
        error: "本次飞书授权已过期，请重新点击“连接飞书”。"
      };
    }
    try {
      await this.runJson(this.larkCli, [
        "auth",
        "login",
        "--device-code",
        deviceCode,
        "--json"
      ], {
        label: "飞书授权完成",
        queue: "lark",
        timeout: 180000
      });
      this.larkStatusCache.value = null;
      this.larkStatusCache.expiresAt = 0;
      return this.feishuSetupStatus({ force: true });
    } catch {
      return {
        ok: false,
        connected: false,
        configured: this.feishuSetupConfigured(),
        cliAvailable: Boolean(this.larkCli),
        userName: "",
        error: "飞书授权尚未完成或已过期，请完成授权后重试。"
      };
    }
  }

  feishuSetupAmbiguity(code, resourceName = "") {
    const error = new Error(code);
    error.code = code;
    error.resourceName = resourceName;
    return error;
  }

  feishuSetupSchemaFailure(code, resourceName, inspection = {}) {
    const error = this.feishuSetupAmbiguity(code, resourceName);
    error.fieldName = inspection.fieldName || "";
    error.reason = inspection.reason || "";
    return error;
  }

  async findFeishuSetupBase() {
    let response;
    try {
      response = await this.lark([
        "base",
        "+title-resolve",
        "--title",
        FEISHU_SETUP_BASE_NAME,
        "--format",
        "json"
      ], {
        label: "飞书资料库定位",
        timeout: 90000
      });
    } catch (error) {
      if (ambiguousFeishuSetupLookup(error)) {
        throw this.feishuSetupAmbiguity("FEISHU_SETUP_AMBIGUOUS_BASE");
      }
      if (missingFeishuSetupLookup(error)) return null;
      throw error;
    }
    const matches = exactFeishuSetupResources(response, FEISHU_SETUP_BASE_NAME, {
      nameKeys: ["name", "title", "file_name"],
      tokenKeys: ["base_token", "app_token", "token", "file_token"]
    });
    if (matches.length > 1) {
      throw this.feishuSetupAmbiguity("FEISHU_SETUP_AMBIGUOUS_BASE");
    }
    return matches[0] || null;
  }

  async findFeishuSetupWiki() {
    const response = await this.lark([
      "wiki",
      "+space-list",
      "--page-all",
      "--page-limit",
      "0",
      "--format",
      "json"
    ], {
      label: "飞书文档库定位",
      timeout: 120000
    });
    const matches = exactFeishuSetupResources(response, FEISHU_SETUP_WIKI_NAME, {
      nameKeys: ["name"],
      tokenKeys: ["space_id", "spaceId"]
    });
    if (matches.length > 1) {
      throw this.feishuSetupAmbiguity("FEISHU_SETUP_AMBIGUOUS_WIKI");
    }
    return matches[0] || null;
  }

  async createFeishuSetupBase() {
    const table = FEISHU_SETUP_TABLES.project;
    const response = await this.lark([
      "base",
      "+base-create",
      "--name",
      FEISHU_SETUP_BASE_NAME,
      "--table-name",
      table.name,
      "--fields",
      JSON.stringify(table.fields.map(feishuSetupFieldPayload)),
      "--time-zone",
      "Asia/Shanghai",
      "--format",
      "json"
    ], {
      label: "飞书资料库创建",
      timeout: 120000
    });
    const token = feishuSetupCreatedToken(response, [
      "created_base_token",
      "base_token",
      "app_token"
    ]);
    if (!token) throw new Error("FEISHU_SETUP_BASE_CREATE_INCOMPLETE");
    const defaultTableToken = feishuSetupCreatedToken(response, [
      "renamed_default_table_id",
      "default_table_id"
    ]);
    return {
      name: FEISHU_SETUP_BASE_NAME,
      token,
      defaultTableToken,
      raw: larkResponseData(response)
    };
  }

  async ensureFeishuSetupTables(baseToken, seedTables = []) {
    const response = await this.lark([
      "base",
      "+table-list",
      "--base-token",
      baseToken,
      "--limit",
      "100",
      "--format",
      "json"
    ], {
      label: "飞书资料表检查",
      timeout: 90000
    });
    const existing = [...seedTables, ...nestedFeishuSetupObjects(larkResponseData(response))
      .map((item) => ({
        name: normalizedFeishuSetupName(item?.name || item?.table_name),
        token: feishuSetupToken(item, ["table_id", "tableId"]),
        created: false
      }))
      .filter((item) => item.name && item.token)];
    const tables = {};
    for (const [key, table] of Object.entries(FEISHU_SETUP_TABLES)) {
      const exact = [...new Map(existing
        .filter((item) => item.name === normalizedFeishuSetupName(table.name))
        .map((item) => [item.token, item])).values()];
      if (exact.length > 1) {
        throw this.feishuSetupAmbiguity("FEISHU_SETUP_AMBIGUOUS_TABLE", table.name);
      }
      if (exact.length === 1) {
        tables[key] = {
          name: table.name,
          token: exact[0].token,
          created: Boolean(exact[0].created),
          schemaCreated: 0
        };
        continue;
      }
      tables[key] = null;
    }

    // Validate every existing same-name table before the first schema write.
    // An incompatible same-name field is never converted or renamed because
    // that could silently corrupt records which predate domi setup.
    const inspections = {};
    for (const [key, table] of Object.entries(FEISHU_SETUP_TABLES)) {
      if (!tables[key]) continue;
      const fieldsResponse = await this.lark([
        "base",
        "+field-list",
        "--base-token",
        baseToken,
        "--table-id",
        tables[key].token,
        "--limit",
        "200",
        "--format",
        "json"
      ], {
        label: `${table.name}字段检查`,
        timeout: 90000
      });
      const inspection = inspectFeishuSetupSchema(table, feishuSetupFieldItems(fieldsResponse));
      if (!inspection.ok) {
        throw this.feishuSetupSchemaFailure("FEISHU_SETUP_SCHEMA_CONFLICT", table.name, inspection);
      }
      inspections[key] = inspection;
    }

    // Create missing tables with the complete contract in one request.
    for (const [key, table] of Object.entries(FEISHU_SETUP_TABLES)) {
      if (tables[key]) continue;
      const created = await this.lark([
        "base",
        "+table-create",
        "--base-token",
        baseToken,
        "--name",
        table.name,
        "--fields",
        JSON.stringify(table.fields.map(feishuSetupFieldPayload)),
        "--format",
        "json"
      ], {
        label: `${table.name}创建`,
        timeout: 120000
      });
      const token = feishuSetupCreatedToken(created, ["table_id", "tableId"]);
      if (!token) throw new Error("FEISHU_SETUP_TABLE_CREATE_INCOMPLETE");
      tables[key] = {
        name: table.name,
        token,
        created: true,
        schemaCreated: table.fields.length
      };
    }

    // Add only fields which are genuinely absent from compatible existing
    // tables. Updates, type conversion, renames and deletion are deliberately
    // out of scope for automatic onboarding.
    for (const [key, table] of Object.entries(FEISHU_SETUP_TABLES)) {
      const missing = inspections[key]?.missing || [];
      for (const definition of missing) {
        await this.lark([
          "base",
          "+field-create",
          "--base-token",
          baseToken,
          "--table-id",
          tables[key].token,
          "--json",
          JSON.stringify(feishuSetupFieldPayload(definition)),
          "--format",
          "json"
        ], {
          label: `${table.name}字段创建`,
          timeout: 120000
        });
        tables[key].schemaCreated += 1;
      }
    }

    // Read back every table before returning a mapping. A partial or timed-out
    // run can then be retried safely without saving an incomplete repository.
    for (const [key, table] of Object.entries(FEISHU_SETUP_TABLES)) {
      const fieldsResponse = await this.lark([
        "base",
        "+field-list",
        "--base-token",
        baseToken,
        "--table-id",
        tables[key].token,
        "--limit",
        "200",
        "--format",
        "json"
      ], {
        label: `${table.name}字段回读`,
        timeout: 90000
      });
      const verified = inspectFeishuSetupSchema(table, feishuSetupFieldItems(fieldsResponse));
      if (!verified.ok || verified.missing.length) {
        throw this.feishuSetupSchemaFailure("FEISHU_SETUP_SCHEMA_VERIFY_FAILED", table.name, verified);
      }
    }
    return tables;
  }

  async createFeishuSetupWiki() {
    const response = await this.lark([
      "wiki",
      "+space-create",
      "--name",
      FEISHU_SETUP_WIKI_NAME,
      "--description",
      "domi 项目文档与投资研究归档",
      "--format",
      "json"
    ], {
      label: "飞书文档库创建",
      timeout: 120000
    });
    const token = feishuSetupCreatedToken(response, ["space_id", "spaceId"]);
    if (!token) throw new Error("FEISHU_SETUP_WIKI_CREATE_INCOMPLETE");
    return { name: FEISHU_SETUP_WIKI_NAME, token, raw: larkResponseData(response) };
  }

  async provisionFeishuSetup() {
    if (this.feishuSetupProvisionPromise) return this.feishuSetupProvisionPromise;
    this.feishuSetupProvisionPromise = (async () => {
      try {
        const status = await this.feishuSetupStatus({ force: true });
        if (!status.connected) {
          throw this.feishuSetupAmbiguity("FEISHU_SETUP_AUTH_REQUIRED");
        }

        // Resolve both resource roots before any write. If either title is
        // ambiguous we stop without creating a second, equally ambiguous root.
        let [base, wiki] = await Promise.all([
          this.findFeishuSetupBase(),
          this.findFeishuSetupWiki()
        ]);
        const baseCreated = !base;
        const wikiCreated = !wiki;
        if (!base) base = await this.createFeishuSetupBase();
        const tables = await this.ensureFeishuSetupTables(base.token, base.defaultTableToken
          ? [{
              name: FEISHU_SETUP_TABLES.project.name,
              token: base.defaultTableToken,
              created: true
            }]
          : []);
        // Only create the Wiki after every existing Base table has passed the
        // schema preflight. A conflicting legacy table therefore causes zero
        // additional Wiki or field writes.
        if (!wiki) wiki = await this.createFeishuSetupWiki();

        return {
          ok: true,
          mapping: {
            projectBaseToken: base.token,
            projectTableId: tables.project.token,
            peopleBaseToken: base.token,
            peopleTableId: tables.people.token,
            radarBaseToken: base.token,
            radarTableId: tables.radar.token,
            wikiSpaceId: wiki.token
          },
          resources: {
            base: { name: FEISHU_SETUP_BASE_NAME, created: baseCreated },
            tables: {
              project: {
                name: tables.project.name,
                created: tables.project.created,
                schemaCreated: tables.project.schemaCreated
              },
              people: {
                name: tables.people.name,
                created: tables.people.created,
                schemaCreated: tables.people.schemaCreated
              },
              radar: {
                name: tables.radar.name,
                created: tables.radar.created,
                schemaCreated: tables.radar.schemaCreated
              }
            },
            wiki: { name: FEISHU_SETUP_WIKI_NAME, created: wikiCreated }
          }
        };
      } catch (error) {
        return { ok: false, error: feishuSetupPublicError(error) };
      }
    })().finally(() => {
      this.feishuSetupProvisionPromise = null;
    });
    return this.feishuSetupProvisionPromise;
  }

  resolvePeopleBase() {
    const settings = this.configProvider();
    const appToken = String(settings.peopleBaseToken || "").trim();
    const tableId = String(settings.peopleTableId || "").trim();
    if (!appToken || !tableId) {
      throw new Error("domi 人脉库连接尚未配置。请在 domi 设置的“资料连接”中填写人脉 Base。 ");
    }
    return { appToken, tableId };
  }

  async fetchRecords({ appToken, tableId, fieldNames }) {
    const items = [];
    let pageToken = "";
    for (let page = 0; page < FEISHU_RECORD_MAX_PAGES; page += 1) {
      const params = { page_size: FEISHU_RECORD_PAGE_SIZE };
      if (pageToken) params.page_token = pageToken;
      const response = await this.withFeishuReadRetry(() =>
        this.lark([
          "api",
          "POST",
          `/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`,
          "--params",
          JSON.stringify(params),
          "--data",
          JSON.stringify({ field_names: fieldNames })
        ])
      );
      const data = response.data || {};
      items.push(...(data.items || []));
      if (!data.has_more) return { items, total: data.total ?? items.length };
      pageToken = data.page_token || "";
      if (!pageToken) break;
    }
    throw new Error("domi Base 记录超过同步上限或分页信息缺失。 ");
  }

  weeklyNewsCacheKey(days, page) {
    return `${WEEKLY_NEWS_CACHE_KEY}:${days}:${page}`;
  }

  loadWeeklyNewsCache(days, page) {
    const cached = this.stateStore.loadCache(this.weeklyNewsCacheKey(days, page));
    if (!cached?.value?.items) return null;
    this.stateStore.upsertNews(cached.value.items);
    return {
      ...cached.value,
      radarCheckedThrough: this.loadWeeklyNewsRadarCheckpoint(),
      radarCheckedThroughByDomain: this.loadWeeklyNewsRadarCheckpoints(),
      ok: true,
      fromCache: true,
      cachedAt: cached.updatedAt
    };
  }

  loadWeeklyNewsRadarCheckpoint() {
    return Math.max(0, ...Object.values(this.loadWeeklyNewsRadarCheckpoints()));
  }

  loadWeeklyNewsRadarCheckpoints() {
    const cached = this.stateStore.loadCache(WEEKLY_NEWS_RADAR_CHECKPOINT_KEY);
    const value = cached?.value || {};
    const domains = {};
    if (value.domains && typeof value.domains === "object") {
      for (const domain of RADAR_DOMAINS) {
        const checkpoint = normalizedEpochMs(value.domains[domain]);
        if (checkpoint) domains[domain] = checkpoint;
      }
      return domains;
    }
    const legacy = normalizedEpochMs(value.checkedThrough);
    if (legacy) {
      for (const domain of LEGACY_RADAR_DOMAINS) domains[domain] = legacy;
    }
    return domains;
  }

  recordWeeklyNewsRadarCheckpoint(request = {}) {
    const checkedThrough = normalizedEpochMs(request.checkedThrough);
    if (!checkedThrough) {
      return { ok: false, error: "行业雷达没有返回有效的检查水位。" };
    }
    if (checkedThrough > Date.now() + 5 * 60 * 1000) {
      return { ok: false, error: "行业雷达返回的检查水位晚于当前时间。" };
    }
    const selectedDomains = Array.isArray(request.domains)
      ? RADAR_DOMAINS.filter((domain) => request.domains.includes(domain))
      : LEGACY_RADAR_DOMAINS;
    if (!selectedDomains.length) {
      return { ok: false, error: "行业雷达没有提供本轮关注领域。" };
    }
    const domains = this.loadWeeklyNewsRadarCheckpoints();
    for (const domain of selectedDomains) {
      domains[domain] = Math.max(Number(domains[domain]) || 0, checkedThrough);
    }
    const radarCheckedThrough = Math.max(0, ...Object.values(domains));
    this.stateStore.saveCache(WEEKLY_NEWS_RADAR_CHECKPOINT_KEY, {
      version: 2,
      checkedThrough: radarCheckedThrough,
      domains
    });
    return { ok: true, radarCheckedThrough, radarCheckedThroughByDomain: domains };
  }

  async weeklyNews(request = {}) {
    const days = Math.min(Math.max(Number(request.days) || 7, 1), 30);
    const limit = Math.min(Math.max(Number(request.limit) || 100, 1), 100);
    const page = Math.min(Math.max(Math.floor(Number(request.page) || 0), 0), 51);
    const now = new Date();
    const rangeEnd = new Date(now.getTime() - page * days * 24 * 60 * 60 * 1000);
    const rangeStart = new Date(rangeEnd.getTime() - days * 24 * 60 * 60 * 1000);
    const cachedPage = this.loadWeeklyNewsCache(days, page);
    const radarCheckedThrough = this.loadWeeklyNewsRadarCheckpoint();
    const radarCheckedThroughByDomain = this.loadWeeklyNewsRadarCheckpoints();
    const localSnapshot = (error = "") => {
      const items = this.stateStore.listNews({
        rangeStart: rangeStart.getTime(),
        rangeEnd: rangeEnd.getTime(),
        limit: 500
      });
      const olderItems = this.stateStore.listNews({
        rangeStart: 0,
        rangeEnd: rangeStart.getTime(),
        limit: 1
      });
      return {
        ok: items.length > 0,
        fromCache: true,
        stale: Boolean(error),
        error,
        checkedAt: cachedPage?.checkedAt || 0,
        contentUpdatedAt: cachedPage?.contentUpdatedAt || cachedPage?.syncedAt || cachedPage?.cachedAt || 0,
        radarCheckedThrough,
        radarCheckedThroughByDomain,
        syncedAt: cachedPage?.contentUpdatedAt || cachedPage?.syncedAt || cachedPage?.cachedAt || 0,
        rangeStart: rangeStart.getTime(),
        rangeEnd: rangeEnd.getTime(),
        page,
        total: items.length,
        hasMore: false,
        hasNewer: page > 0,
        hasOlder: olderItems.length > 0,
        sourceUrl: cachedPage?.sourceUrl || "",
        items
      };
    };
    if (request.cacheOnly) {
      if (cachedPage) return cachedPage;
      const local = localSnapshot();
      return local.items.length > 0 ? local : { ...local, ok: false, cacheMiss: true };
    }
    let source;
    try {
      source = this.readRadarConfig();
      if (source.backend === "local") {
        const authoritativeItems = this.withLocalRepository(source, (repository) => repository.listNews({
          rangeStart: rangeStart.getTime(),
          rangeEnd: rangeEnd.getTime(),
          limit: null
        }));
        this.stateStore.replaceNewsRange(authoritativeItems, {
          rangeStart: rangeStart.getTime(),
          rangeEnd: rangeEnd.getTime(),
          cachePrefix: WEEKLY_NEWS_CACHE_KEY,
          industryCacheKey: `industry-overview-v1:${crypto.createHash("sha256")
            .update(JSON.stringify([path.resolve(source.localDatabasePath), path.resolve(source.localLibraryDir)]))
            .digest("hex")}`
        });
        const items = authoritativeItems.slice(0, 500);
        const olderItems = this.withLocalRepository(source, (repository) => repository.listNews({
          rangeStart: 0,
          rangeEnd: rangeStart.getTime(),
          limit: 1
        }));
        const timestamps = resolveWeeklyNewsTimestamps(cachedPage, items);
        const snapshot = {
          ok: true,
          backend: "local",
          checkedAt: timestamps.checkedAt,
          contentUpdatedAt: timestamps.contentUpdatedAt,
          radarCheckedThrough,
          radarCheckedThroughByDomain,
          syncedAt: timestamps.contentUpdatedAt,
          contentChanged: timestamps.changed,
          rangeStart: rangeStart.getTime(),
          rangeEnd: rangeEnd.getTime(),
          page,
          total: items.length,
          hasMore: false,
          hasNewer: page > 0,
          hasOlder: page < 51 && olderItems.length > 0,
          sourceUrl: "",
          items
        };
        this.stateStore.saveCache(this.weeklyNewsCacheKey(days, page), snapshot);
        return snapshot;
      }
    } catch (error) {
      const fallback = localSnapshot(error instanceof Error ? error.message : String(error));
      if (fallback.items.length > 0) return fallback;
      throw error;
    }
    const exactDate = (date) => {
      const datePart = [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0")
      ].join("-");
      const timePart = [
        String(date.getHours()).padStart(2, "0"),
        String(date.getMinutes()).padStart(2, "0")
      ].join(":");
      return `ExactDate(${datePart} ${timePart})`;
    };
    try {
      const conditions = [
        ["信息发布时间", ">", exactDate(rangeStart)],
        ["是否值得关注", "==", true]
      ];
      if (page > 0) conditions.splice(1, 0, ["信息发布时间", "<", exactDate(rangeEnd)]);
      const filter = { logic: "and", conditions };
      const sort = [
        { field: "信息发布时间", desc: true },
        { field: "重要性评分", desc: true }
      ];
      const args = [
        "base",
        "+record-list",
        "--base-token",
        source.appToken,
        "--table-id",
        source.tableId,
        "--filter-json",
        JSON.stringify(filter),
        "--sort-json",
        JSON.stringify(sort),
        "--limit",
        String(limit),
        "--format",
        "json"
      ];
      for (const fieldName of WEEKLY_NEWS_FIELDS) args.push("--field-id", fieldName);
      const result = await this.lark(args);
      const data = result.data || {};
      const fields = data.fields || [];
      const rows = data.data || [];
      const recordIds = data.record_id_list || [];
      const items = rows.map((row, index) => {
        const values = Object.fromEntries(fields.map((field, fieldIndex) => [field, row[fieldIndex]]));
        return {
          recordId: String(recordIds[index] || ""),
          title: textValue(values["新闻标题"]).trim(),
          domains: stringList(values["领域"]),
          subdomains: stringList(values["子领域"]),
          types: stringList(values["信息类型"]),
          publishedAt: timestampValue(values["信息发布时间"]),
          summary: textValue(values["新闻核心内容"]).trim(),
          investmentMeaning: textValue(values["投资含义"]).trim(),
          url: normalizeWebResource(values["原文链接"]),
          source: textValue(values["来源名称"]).trim(),
          companies: textValue(values["涉及公司"]).trim(),
          institutions: textValue(values["涉及机构"]).trim(),
          importance: Number(values["重要性评分"]) || 0,
          confidence: Number(values["可信度"]) || 0,
          evidenceStatus: textValue(values["证据状态"]).trim(),
          action: textValue(values["建议动作"]).trim()
        };
      }).filter((item) => item.recordId && item.title && item.publishedAt);

      this.stateStore.upsertNews(items);
      const preservedItems = this.stateStore.listNews({
        rangeStart: rangeStart.getTime(),
        rangeEnd: rangeEnd.getTime(),
        limit: 500
      });
      const olderItems = this.stateStore.listNews({
        rangeStart: 0,
        rangeEnd: rangeStart.getTime(),
        limit: 1
      });
      const timestamps = resolveWeeklyNewsTimestamps(cachedPage, preservedItems);
      const snapshot = {
        ok: true,
        checkedAt: timestamps.checkedAt,
        contentUpdatedAt: timestamps.contentUpdatedAt,
        radarCheckedThrough,
        radarCheckedThroughByDomain,
        syncedAt: timestamps.contentUpdatedAt,
        contentChanged: timestamps.changed,
        rangeStart: rangeStart.getTime(),
        rangeEnd: rangeEnd.getTime(),
        page,
        total: preservedItems.length,
        hasMore: Boolean(data.has_more),
        hasNewer: page > 0,
        hasOlder: page < 51 && (Boolean(data.has_more) || items.length >= limit || olderItems.length > 0),
        sourceUrl: source.baseUrl,
        items: preservedItems
      };
      this.stateStore.saveCache(this.weeklyNewsCacheKey(days, page), snapshot);
      return snapshot;
    } catch (error) {
      const fallback = localSnapshot(error instanceof Error ? error.message : String(error));
      if (fallback.items.length > 0) return fallback;
      throw error;
    }
  }

  taskBoardCacheIdentity(settings = this.configProvider()) {
    if (settings.storageBackend === "local") {
      const localRepositoryDir = resolveHomePath(settings.localRepositoryDir);
      return localRepositoryDir
        ? `local:${path.resolve(localRepositoryDir, LOCAL_TODO_DOCUMENT_NAME)}`
        : "";
    }
    const legacyDocument = String(settings.taskDocumentUrl || "").trim();
    if (legacyDocument) return legacyDocument;
    const wikiSpaceId = String(settings.wikiSpaceId || "").trim();
    return wikiSpaceId ? `wiki:${wikiSpaceId}` : "";
  }

  async taskWikiChildren(wikiSpaceId, parentNodeToken = "") {
    const args = [
      "wiki",
      "+node-list",
      "--space-id",
      wikiSpaceId,
      "--page-all",
      "--page-limit",
      "0",
      "--format",
      "json"
    ];
    if (parentNodeToken) args.push("--parent-node-token", parentNodeToken);
    const response = await this.withFeishuReadRetry(() => this.lark(args, {
      label: `${TASK_DOCUMENT_TITLE} 文档定位`,
      timeout: 120000
    }));
    return larkResponseItems(response);
  }

  async findTaskDocumentBySearch(wikiSpaceId) {
    const results = [];
    for (const title of [TASK_DOCUMENT_TITLE, ...LEGACY_TASK_DOCUMENT_TITLES]) {
      let pageToken = "";
      for (let page = 0; page < 5; page += 1) {
        const args = [
          "drive",
          "+search",
          "--query",
          `intitle:${title}`,
          "--only-title",
          "--space-ids",
          wikiSpaceId,
          "--page-size",
          "20",
          "--format",
          "json"
        ];
        if (pageToken) args.push("--page-token", pageToken);
        const response = await this.withFeishuReadRetry(() => this.lark(args, {
          label: `${TASK_DOCUMENT_TITLE} 文档搜索`,
          timeout: 90000
        }));
        const data = larkResponseData(response);
        results.push(...(data?.results || data?.items || []));
        if (!data?.has_more || !data?.page_token) break;
        pageToken = String(data.page_token);
      }
    }

    const matchingLocators = [...new Map(results
      .filter((result) => isTaskDocumentTitle(taskSearchResultTitle(result)))
      .map(taskSearchResultLocator)
      .filter((locator) => locator.token)
      .map((locator) => [`${locator.token}:${locator.objType}`, locator])).values()];
    const matches = [];
    for (const locator of matchingLocators) {
      const args = [
        "wiki",
        "+node-get",
        "--node-token",
        locator.token,
        "--space-id",
        wikiSpaceId,
        "--format",
        "json"
      ];
      if (locator.objType) args.push("--obj-type", locator.objType);
      const response = await this.withFeishuReadRetry(() => this.lark(args, {
        label: `${TASK_DOCUMENT_TITLE} 文档解析`,
        timeout: 90000
      }));
      const data = larkResponseData(response);
      const node = data?.node || data;
      if (isTaskDocumentTitle(taskWikiNodeTitle(node))) {
        matches.push(node);
      }
    }
    return matches;
  }

  async findTaskDocumentByTraversal(wikiSpaceId) {
    const roots = await this.taskWikiChildren(wikiSpaceId);
    const queue = roots.map((node) => ({ node, depth: 0 }));
    const seen = new Set();
    const matches = [];
    let calls = 1;
    let truncated = false;

    while (queue.length) {
      if (seen.size >= MAX_TASK_WIKI_NODES) {
        truncated = true;
        break;
      }
      const { node, depth } = queue.shift();
      const nodeToken = taskWikiNodeToken(node);
      const dedupeKey = nodeToken || `${depth}:${taskWikiNodeTitle(node)}:${seen.size}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      if (isTaskDocumentTitle(taskWikiNodeTitle(node))) {
        matches.push(node);
      }

      const hasChild = node?.has_child ?? node?.hasChild;
      if (hasChild === false) continue;
      if (depth >= MAX_TASK_WIKI_DEPTH || calls >= MAX_TASK_WIKI_LIST_CALLS) {
        truncated = true;
        continue;
      }
      if (!nodeToken) continue;
      const children = await this.taskWikiChildren(wikiSpaceId, nodeToken);
      calls += 1;
      queue.push(...children.map((child) => ({ node: child, depth: depth + 1 })));
    }

    if (!matches.length && truncated) {
      throw new Error(`飞书文档库层级过深或内容过多，未能安全定位“${TASK_DOCUMENT_TITLE}”；为避免重复创建，本次没有写入。`);
    }
    return matches;
  }

  taskDocumentCandidate(match) {
    const objType = String(match?.obj_type || match?.objType || "docx");
    return {
      document: taskWikiDocumentToken(match),
      nodeToken: taskWikiNodeToken(match),
      title: taskWikiNodeTitle(match),
      objType,
      created: false
    };
  }

  async inspectTaskDocumentCandidate(candidate) {
    try {
      const response = await this.withFeishuReadRetry(() => this.lark([
        "docs",
        "+fetch",
        "--doc",
        candidate.document,
        "--detail",
        "with-ids"
      ], {
        label: `${TASK_DOCUMENT_TITLE} 重复文档核验`,
        timeout: 90000
      }));
      const parsed = parseTaskLedger(response);
      return {
        candidate,
        inspected: true,
        parsed,
        taskCount: parsed.found ? parsed.ledger.tasks.length : 0
      };
    } catch (error) {
      return {
        candidate,
        inspected: false,
        parsed: null,
        taskCount: 0,
        error
      };
    }
  }

  async selectTaskDocumentCandidate(matches) {
    const candidates = [...new Map(matches
      .map((match) => this.taskDocumentCandidate(match))
      .map((candidate) => [
        candidate.document || `${candidate.nodeToken}:${candidate.title}`,
        candidate
      ])).values()];
    const documentCandidates = candidates.filter((candidate) =>
      candidate.objType === "docx" && candidate.document
    );
    if (!documentCandidates.length) {
      if (candidates.some((candidate) => candidate.objType !== "docx")) {
        throw new Error(`飞书文档库中的“${TASK_DOCUMENT_TITLE}”不是文档类型，无法作为待办事项看板数据源。`);
      }
      throw new Error(`已找到“${TASK_DOCUMENT_TITLE}”，但飞书没有返回对应文档标识。`);
    }
    if (documentCandidates.length === 1) return documentCandidates[0];

    const inspected = await Promise.all(
      documentCandidates.map((candidate) => this.inspectTaskDocumentCandidate(candidate))
    );
    const inspectionComplete = inspected.every((item) =>
      item.inspected && !item.parsed?.error
    );
    if (inspectionComplete) {
      const taskful = inspected.filter((item) => item.taskCount > 0);
      if (taskful.length === 1) {
        const selected = taskful[0].candidate;
        return {
          ...selected,
          skipTitleMigration: isLegacyTaskDocumentTitle(selected.title)
            && documentCandidates.some((candidate) =>
              taskDocumentTitleKey(candidate.title) === taskDocumentTitleKey(TASK_DOCUMENT_TITLE)
            )
        };
      }

      if (!taskful.length) {
        const canonical = inspected.filter((item) =>
          taskDocumentTitleKey(item.candidate.title) === taskDocumentTitleKey(TASK_DOCUMENT_TITLE)
        );
        if (canonical.length === 1) return canonical[0].candidate;

        const initialized = inspected.filter((item) => item.parsed?.found);
        if (initialized.length === 1) return initialized[0].candidate;
      }
    }

    throw new Error(
      `当前飞书文档库中存在多个含有效数据的“${TASK_DOCUMENT_TITLE}”或旧版“1.Task”文档，`
      + "为避免遗漏待办事项，本次没有自动选择。"
    );
  }

  async findTaskDocument(wikiSpaceId) {
    let matches;
    try {
      matches = await this.findTaskDocumentBySearch(wikiSpaceId);
    } catch {
      matches = await this.findTaskDocumentByTraversal(wikiSpaceId);
    }
    if (!matches.length) {
      return null;
    }
    return this.selectTaskDocumentCandidate(matches);
  }

  async migrateTaskDocumentTitle(wikiSpaceId, source) {
    if (!isLegacyTaskDocumentTitle(source.title) || source.skipTitleMigration) return source;
    if (!source.nodeToken) {
      throw new Error(`已找到旧版“${source.title}”，但飞书没有返回可用于改名的节点标识。`);
    }
    await this.lark([
      "drive",
      "files",
      "patch",
      "--file-token",
      source.nodeToken,
      "--type",
      "wiki",
      "--data",
      JSON.stringify({ new_title: TASK_DOCUMENT_TITLE }),
      "--format",
      "json"
    ], {
      label: `${TASK_DOCUMENT_TITLE} 文档改名`,
      timeout: 90000
    });
    const response = await this.withFeishuReadRetry(() => this.lark([
      "wiki",
      "+node-get",
      "--node-token",
      source.nodeToken,
      "--space-id",
      wikiSpaceId,
      "--format",
      "json"
    ], {
      label: `${TASK_DOCUMENT_TITLE} 改名验证`,
      timeout: 90000
    }));
    const node = larkResponseData(response)?.node || larkResponseData(response);
    if (taskDocumentTitleKey(taskWikiNodeTitle(node)) !== taskDocumentTitleKey(TASK_DOCUMENT_TITLE)) {
      throw new Error(`旧版“${source.title}”已提交改名，但回读仍不是“${TASK_DOCUMENT_TITLE}”。`);
    }
    return { ...source, title: TASK_DOCUMENT_TITLE, migrated: true };
  }

  async initializeTaskDocument(document) {
    const emptyLedger = normalizeTaskLedger();
    await this.lark([
      "docs",
      "+update",
      "--doc",
      document,
      "--command",
      "append",
      "--content",
      renderTaskLedger(emptyLedger)
    ], {
      label: `${TASK_DOCUMENT_TITLE} 初始化`,
      timeout: 90000
    });
    const verified = await this.withFeishuReadRetry(() => this.lark([
      "docs",
      "+fetch",
      "--doc",
      document,
      "--detail",
      "with-ids"
    ], {
      label: `${TASK_DOCUMENT_TITLE} 初始化验证`,
      timeout: 90000
    }));
    const parsed = parseTaskLedger(verified);
    if (!parsed.found || !parsed.blockId) {
      throw new Error(`${TASK_DOCUMENT_TITLE} 已创建，但待办事项数据块初始化后回读验证失败。`);
    }
    return parsed.ledger;
  }

  async createTaskDocument(wikiSpaceId) {
    const response = await this.lark([
      "wiki",
      "+node-create",
      "--space-id",
      wikiSpaceId,
      "--title",
      TASK_DOCUMENT_TITLE,
      "--obj-type",
      "docx",
      "--format",
      "json"
    ], {
      label: `${TASK_DOCUMENT_TITLE} 文档创建`,
      timeout: 120000
    });
    const document = taskWikiDocumentToken(larkResponseData(response));
    if (!document) {
      throw new Error(`飞书已执行“${TASK_DOCUMENT_TITLE}”创建请求，但没有返回可用的文档标识。`);
    }
    await this.initializeTaskDocument(document);
    return { document, created: true };
  }

  async taskDocumentSource(options = {}) {
    const settings = options.settings || this.configProvider();
    if (settings.storageBackend === "local") {
      const localRepositoryDir = resolveHomePath(settings.localRepositoryDir);
      if (!localRepositoryDir) {
        throw new Error(`本地资料库尚未配置，无法定位 ${LOCAL_TODO_DOCUMENT_NAME}。`);
      }
      const rootPath = path.resolve(localRepositoryDir);
      const document = path.join(rootPath, LOCAL_TODO_DOCUMENT_NAME);
      const cached = localMirror.enabled(rootPath) && localMirror.lookup(rootPath, document);
      const existing = localMirror.enabled(rootPath) && settings.localDatabasePath
        && fs.existsSync(settings.localDatabasePath);
      if (!cached && !existing && options.createIfMissing) ensureDocumentLibraryStructure(rootPath);
      if (!cached && !fs.existsSync(document)) {
        throw new Error(`当前本地资料库中未找到“${LOCAL_TODO_DOCUMENT_NAME}”。`);
      }
      return {
        backend: "local",
        document,
        cacheIdentity: `local:${document}`,
        created: false,
        source: "library"
      };
    }
    if (settings.storageBackend !== "feishu") {
      throw new Error("当前资料库模式不支持待办事项看板。");
    }
    const wikiSpaceId = String(settings.wikiSpaceId || "").trim();
    const legacyDocument = String(settings.taskDocumentUrl || "").trim();
    const cacheIdentity = this.taskBoardCacheIdentity(settings);
    if (legacyDocument) {
      return { document: legacyDocument, cacheIdentity, created: false, source: "legacy" };
    }
    if (!wikiSpaceId) {
      throw new Error("飞书文档库尚未配置。请先完成项目库、人脉库和 Wiki 的资料连接。");
    }
    const cached = this.taskDocumentSources.get(wikiSpaceId);
    if (cached) return { ...cached, cacheIdentity, source: "library" };

    const found = await this.findTaskDocument(wikiSpaceId);
    if (found) {
      const migrated = await this.migrateTaskDocumentTitle(wikiSpaceId, found);
      this.taskDocumentSources.set(wikiSpaceId, migrated);
      return { ...migrated, cacheIdentity, source: "library" };
    }
    if (!options.createIfMissing) {
      throw new Error(`当前飞书文档库中未找到“${TASK_DOCUMENT_TITLE}”。`);
    }
    const created = await this.createTaskDocument(wikiSpaceId);
    this.taskDocumentSources.set(wikiSpaceId, created);
    return { ...created, cacheIdentity, source: "library" };
  }

  async ensureTaskDocument(options = {}) {
    const source = await this.taskDocumentSource({ ...options, createIfMissing: true });
    return { ok: true, created: source.created };
  }

  loadTaskBoardCache(document) {
    if (!String(document || "").trim()) return null;
    const cached = this.stateStore.loadCache(taskBoardCacheKey(document));
    return cached?.value || null;
  }

  saveTaskBoardCache(ledger, document, options = {}) {
    const snapshot = {
      ok: true,
      configured: true,
      stale: Boolean(options.stale),
      syncedAt: Date.now(),
      updatedAt: ledger.updatedAt,
      tasks: ledger.tasks,
      ...(options.integrity || {})
    };
    this.stateStore.saveCache(taskBoardCacheKey(document), snapshot);
    return snapshot;
  }

  async fetchTaskLedger(options = {}) {
    const source = options.source || await this.taskDocumentSource(options);
    if (source.backend === "local") {
      const root = path.dirname(source.document);
      const row = localMirror.enabled(root) ? localMirror.read(root, source.document, text => {
        if (!parseTaskLedger(text).found) throw Error("待办文件数据块无效，已停止导入。");
      }) : null;
      const content = row?.content ?? fs.readFileSync(source.document, "utf8");
      const parsed = parseTaskLedger(content);
      if (!parsed.found) {
        throw new Error(parsed.error || `${LOCAL_TODO_DOCUMENT_NAME} 尚未初始化待办事项数据块。`);
      }
      return { ...parsed, source, content, row };
    }
    const result = await this.withFeishuReadRetry(() => this.lark([
      "docs",
      "+fetch",
      "--doc",
      source.document,
      "--detail",
      "with-ids"
    ], {
      label: `${TASK_DOCUMENT_TITLE} 待办事项读取`,
      timeout: 90000
    }));
    const parsed = parseTaskLedger(result);
    if (!parsed.found) {
      throw new Error(parsed.error || `${TASK_DOCUMENT_TITLE} 尚未初始化待办事项数据块。请在待办事项看板点击“同步”。`);
    }
    if (!parsed.blockId) {
      throw new Error(`${TASK_DOCUMENT_TITLE} 数据块缺少 block ID，无法进行安全的局部更新。`);
    }
    return { ...parsed, source };
  }

  async taskBoard(request = {}) {
    const settings = this.configProvider();
    const localMode = settings.storageBackend === "local";
    const configured = localMode
      ? Boolean(String(settings.localRepositoryDir || "").trim())
      : Boolean(
        String(settings.taskDocumentUrl || "").trim()
        || String(settings.wikiSpaceId || "").trim()
      );
    const cacheIdentity = this.taskBoardCacheIdentity(settings);
    const cached = this.loadTaskBoardCache(cacheIdentity);
    if (!configured) {
      return {
        ok: false,
        configured: false,
        stale: false,
        syncedAt: cached?.syncedAt || 0,
        updatedAt: cached?.updatedAt || null,
        tasks: [],
        error: localMode
          ? `本地资料库尚未配置，无法定位 ${LOCAL_TODO_DOCUMENT_NAME}。`
          : `飞书资料库尚未配置，无法定位 ${TASK_DOCUMENT_TITLE}。`
      };
    }
    if (request.cacheOnly) {
      return cached || {
        ok: true,
        configured: true,
        stale: false,
        syncedAt: 0,
        updatedAt: null,
        tasks: []
      };
    }
    try {
      const source = await this.taskDocumentSource({ createIfMissing: true });
      const { ledger, content, row } = await this.fetchTaskLedger({ source });
      const integrity = source.backend === "local" ? {
        ...localTaskReceipt(source.document, content, ledger, row?.receipt),
        ...(row ? { exportState:row.state } : {})
      } : {};
      return this.saveTaskBoardCache(ledger, source.cacheIdentity, { integrity });
    } catch (error) {
      if (cached) {
        return {
          ...cached,
          ok: false,
          stale: true,
          error: localMode
            ? error instanceof Error ? error.message : String(error)
            : describeFeishuSyncError(error, { hasCache: true })
        };
      }
      return {
        ok: false,
        configured: true,
        stale: false,
        syncedAt: 0,
        updatedAt: null,
        tasks: [],
        error: localMode
          ? error instanceof Error ? error.message : String(error)
          : describeFeishuSyncError(error)
      };
    }
  }

  async updateTask(request = {}) {
    const taskId = boundedTaskText(request.taskId, 120);
    const status = String(request.status || "");
    if (!taskId) throw new Error("缺少任务 ID。");
    if (!["open", "in_progress", "done", "ignored"].includes(status)) {
      throw new Error("不支持的任务状态。");
    }

    const current = await this.fetchTaskLedger();
    const task = current.ledger.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`${TASK_DOCUMENT_TITLE} 中没有找到该待办事项，可能已被其他设备更新。`);
    const now = new Date().toISOString();
    task.status = status;
    task.updatedAt = now;
    if (status === "ignored") task.ignoredAt = now;
    else delete task.ignoredAt;
    if (status === "done") task.completedAt = now;
    else delete task.completedAt;
    current.ledger.updatedAt = now;

    if (current.source.backend === "local") {
      const nextContent = replaceTaskLedgerDocumentContent(current.content, current.ledger);
      if (current.row) {
        localMirror.save(path.dirname(current.source.document), current.source.document, nextContent, current.row.digest);
      } else {
        const temporaryPath = `${current.source.document}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(temporaryPath, nextContent, { encoding: "utf8", mode: 0o600 });
        fs.renameSync(temporaryPath, current.source.document);
        fs.chmodSync(current.source.document, 0o600);
      }
    } else {
      await this.lark([
        "docs",
        "+update",
        "--doc",
        current.source.document,
        "--command",
        "block_replace",
        "--block-id",
        current.blockId,
        "--content",
        renderTaskLedger(current.ledger)
      ], {
        label: `${TASK_DOCUMENT_TITLE} 状态更新`,
        timeout: 90000
      });
    }

    const verified = await this.fetchTaskLedger({ source: current.source });
    const verifiedTask = verified.ledger.tasks.find((item) => item.id === taskId);
    if (!verifiedTask || verifiedTask.status !== status) {
      const title = current.source.backend === "local"
        ? LOCAL_TODO_DOCUMENT_NAME
        : TASK_DOCUMENT_TITLE;
      throw new Error(`${title} 状态写入后回读验证失败。`);
    }
    return {
      ok: true,
      task: verifiedTask,
      snapshot: this.saveTaskBoardCache(verified.ledger, verified.source.cacheIdentity, {
        integrity: verified.row ? { exportState:verified.row.state,
          ...localTaskReceipt(verified.source.document,verified.content,verified.ledger,verified.row.receipt) } : {}
      })
    };
  }

  normalizeProjects(records) {
    return records.items
      .map((record) => {
        const fields = record.fields || {};
        return {
          recordId: record.record_id,
          name: textValue(fields["公司名称"]).trim(),
          domain: textValue(fields["领域"]),
          subdomains: stringList(fields["子领域"]),
          status: textValue(fields["进展状态"]),
          rating: textValue(fields["项目评级"]),
          notes: textValue(fields["Notes"]),
          cities: stringList(fields["城市"]),
          investors: stringList(fields["投资机构"]),
          createdAt: normalizedEpochMs(timestampValue(fields["入库时间"]))
            || normalizedEpochMs(timestampValue(record.created_time ?? record.createdTime))
            || null,
          lastFollowup: timestampValue(fields["最后更新时间"] ?? fields["最近跟进时间"]),
          link: textValue(fields["链接"])
        };
      })
      .filter((item) => item.recordId && item.name);
  }

  normalizePeople(records) {
    return records.items
      .map((record) => {
        const fields = record.fields || {};
        return {
          recordId: record.record_id,
          name: textValue(fields["人名"]).trim(),
          types: stringList(fields["类型"]),
          organization: textValue(fields["所属组织&身份"]),
          status: textValue(fields["进展状态"]),
          rating: textValue(fields["评级"]),
          createdAt: normalizedEpochMs(timestampValue(fields["入库时间"]))
            || normalizedEpochMs(timestampValue(record.created_time ?? record.createdTime))
            || null,
          lastContact: timestampValue(fields["最后联系日期"]),
          cities: stringList(fields["城市"]),
          link: textValue(fields["链接"]),
          documents: interactionDocumentsValue(fields["交流文档"]),
          interactionDocuments: interactionDocumentsValue(fields["交流文档"])
        };
      })
      .filter((item) => item.recordId && item.name);
  }

  async status(pluginInput) {
    const plugin = pluginInput || this.findPlugin();
    const settings = this.configProvider();
    const localMode = settings.storageBackend === "local";
    const plaudDisabled = settings.plaudConnectionMode === "disabled";
    const activePlaudQueue = plaudDisabled ? [] : this.loadActivePlaudWorkflowRecords();
    const queue = plaudDisabled
      ? { count: 0, items: [], disabled: true }
      : {
          count: activePlaudQueue.length,
          items: activePlaudQueue
        };
    const [larkResult] = await Promise.allSettled([
      localMode
        ? Promise.resolve({
            ok: true,
            disabled: true,
            cliPath: "",
            userName: "",
            appName: "本地资料库",
            tokenStatus: "",
            error: ""
          })
        : this.larkStatus()
    ]);
    const lark = larkResult.status === "fulfilled" ? larkResult.value : null;
    const queueStages = {};
    for (const item of queue?.items || []) {
      queueStages[item.stage || "unknown"] = (queueStages[item.stage || "unknown"] || 0) + 1;
    }
    return {
      plugin: {
        ok: true,
        version: plugin.version,
        displayName: plugin.manifest?.interface?.displayName || "domi",
        root: plugin.root
      },
      lark: {
        ok: larkResult.status === "fulfilled" && Boolean(lark?.ok),
        disabled: Boolean(lark?.disabled),
        userName: lark?.userName || "",
        appName: lark?.appName || "",
        error: larkResult.status === "rejected" ? larkResult.reason.message : lark?.error || ""
      },
      plaud: {
        ok: !plaudDisabled
          && Boolean(this.plaudRemoteHealth?.ok),
        disabled: plaudDisabled,
        queueCount: queue?.count || 0,
        queueStages,
        ...(this.plaudRemoteHealth?.httpStatus !== undefined ? { httpStatus: this.plaudRemoteHealth.httpStatus } : {}),
        ...(this.plaudRemoteHealth?.apiStatus !== undefined ? { apiStatus: this.plaudRemoteHealth.apiStatus } : {}),
        error: plaudDisabled
          ? ""
          : this.plaudRemoteHealth?.error
            || ""
      }
    };
  }

  loadCache() {
    const cached = this.stateStore.loadCache(CACHE_KEY);
    return cached ? { ok: true, snapshot: cached.value, updatedAt: cached.updatedAt } : { ok: true };
  }

  localMigrationSource(settingsInput) {
    const settings = settingsInput || this.configProvider();
    const localLibraryDir = resolveHomePath(settings.localRepositoryDir);
    const localDatabasePath = resolveHomePath(settings.localDatabasePath);
    if (!localLibraryDir || !localDatabasePath) {
      throw new Error("本地资料库尚未配置，无法生成迁移计划。");
    }
    return {
      backend: "local",
      localLibraryDir,
      localDatabasePath
    };
  }

  previewLocalToFeishu(settingsInput) {
    const source = this.localMigrationSource(settingsInput);
    const plugin = this.findPlugin();
    return this.withLocalRepository(source, (repository) => {
      const migration = new LocalToFeishuMigration({
        repository,
        pluginRoot: plugin.root,
        libraryRoot: source.localLibraryDir,
        runLark: (args, options) => this.lark(args, options)
      });
      return migration.preview();
    });
  }

  async migrateLocalToFeishu({ sourceSettings, targetSettings }) {
    const source = this.localMigrationSource(sourceSettings);
    const plugin = this.findPlugin();
    const health = await this.larkStatus();
    if (!health.ok) {
      return {
        ok: false,
        projectCount: 0,
        migratedProjectCount: 0,
        peopleCount: 0,
        migratedPeopleCount: 0,
        newsCount: 0,
        migratedNewsCount: 0,
        documentCount: 0,
        assetCount: 0,
        migrated: [],
        migratedProjects: [],
        migratedPeople: [],
        migratedNews: [],
        failed: [],
        error: health.error || "飞书用户身份未就绪，请先重新授权。"
      };
    }
    return this.withLocalRepository(source, (repository) => {
      const migration = new LocalToFeishuMigration({
        repository,
        pluginRoot: plugin.root,
        libraryRoot: source.localLibraryDir,
        runLark: (args, options) => this.lark(args, {
          label: "本地资料迁移到飞书",
          ...options
        })
      });
      return migration.run(targetSettings);
    });
  }

  async publishLocalMarkdownToFeishu(request = {}) {
    const settings = this.configProvider();
    const libraryRoot = resolveHomePath(settings.localRepositoryDir);
    if (!libraryRoot) {
      return {
        ok: false,
        stage: "preflight",
        remoteWrite: false,
        error: "本地资料库尚未配置，无法发布飞书文档副本。"
      };
    }
    if (!this.domiConfigPath) {
      return {
        ok: false,
        stage: "preflight",
        remoteWrite: false,
        error: "domi 的 Application Support 私有状态目录尚未就绪，无法安全保存飞书发布清单。"
      };
    }
    const health = await this.larkStatus();
    if (!health.ok) {
      return {
        ok: false,
        stage: "connection",
        remoteWrite: false,
        error: health.error || "飞书用户身份未就绪，请先连接飞书。"
      };
    }
    const publisher = new FeishuMarkdownPublisher({
      runLark: (args, options) => this.lark(args, {
        label: "本地 Markdown 发布到飞书",
        ...options
      })
    });
    return publisher.publish({
      sourcePath: request.sourcePath,
      libraryRoot,
      stateRoot: path.join(path.dirname(path.resolve(this.domiConfigPath)), "feishu-markdown-manifests"),
      title: request.title,
      parentToken: request.parentToken,
      documentId: request.documentId,
      documentUrl: request.documentUrl
    });
  }

  refreshIndustryOverviews(request = {}) {
    const source = this.readProjectConfig();
    if (source.backend !== "local") {
      return { ok: false, entries: [], error: "行业速览需要本地资料库；当前资料库保持不变。" };
    }
    if (!this.industryOverviewCache) {
      const { IndustryOverviewService } = require("./industry-overview-service.cjs");
      this.industryOverviewCache = new IndustryOverviewService({ stateStore: this.stateStore });
    }
    return this.industryOverviewCache.read(source, { force: request?.force === true, cachedOnly: request?.cachedOnly === true });
  }

  async closeIndustryOverviews() {
    const service = this.industryOverviewCache;
    this.industryOverviewCache = null;
    await service?.close();
  }

  databaseSnapshot() {
    const source = this.readProjectConfig();
    if (source.backend !== "local") {
      return {
        ok: false,
        backend: source.backend,
        editable: false,
        loadedAt: Date.now(),
        projects: [],
        people: [],
        news: [],
        taxonomy: { domains: [], customSubdomains: [] },
        classificationReviews: [],
        error: "客户端内直接编辑数据库目前仅支持本地资料库；飞书资料库请继续通过同步工作流维护。"
      };
    }
    const snapshot = this.withLocalRepository(source, (repository) => {
      repository.cleanupStructuralGhostProjects();
      return {
        ok: true,
        backend: "local",
        editable: true,
        loadedAt: Date.now(),
        projects: repository.listProjects(),
        people: repository.listPeople(),
        news: repository.listAllNews(),
        taxonomy: repository.listTaxonomy(),
        classificationReviews: repository.listClassificationReviews()
      };
    });
    const pending = this.withLocalRepository(source, (repository) =>
      repository.listPendingMaterializations()
    );
    for (const item of pending) {
      this.scheduleDatabaseMaterialization(source, item.entityType, item.recordId);
    }
    return snapshot;
  }

  previewDatabaseRecord(request = {}) {
    const source = this.readProjectConfig();
    if (source.backend !== "local") {
      return {
        ok: false,
        error: "客户端内文档预览目前仅支持本地资料库。"
      };
    }
    return this.withLocalRepository(source, (repository) =>
      repository.resolvePreviewDocument(request.entityType, request.recordId)
    );
  }

  deleteDatabaseRecord(request = {}) {
    const source = this.readProjectConfig();
    if (source.backend !== "local") {
      return {
        ok: false,
        error: "客户端内删除目前仅支持本地资料库。"
      };
    }
    const result = this.withLocalRepository(source, (repository) =>
      repository.deleteDatabaseRecord(request)
    );
    this.materialIndexCache.clear();
    let snapshot;
    if (result.entityType === "project" || result.entityType === "person") {
      const cached = this.stateStore.loadCache(CACHE_KEY)?.value;
      if (cached?.backend === "local") {
        const collectionKey = result.entityType === "project" ? "projects" : "people";
        const currentItems = Array.isArray(cached[collectionKey]) ? cached[collectionKey] : [];
        const nextItems = currentItems.filter((item) => item.recordId !== result.recordId);
        snapshot = {
          ...cached,
          syncedAt: Date.now(),
          [collectionKey]: nextItems,
          sources: {
            ...(cached.sources || {}),
            [collectionKey]: {
              ...(cached.sources?.[collectionKey] || {}),
              total: nextItems.length
            }
          }
        };
        this.stateStore.saveCache(CACHE_KEY, snapshot);
      }
    }
    return {
      ...result,
      snapshot,
      updatedAt: Date.now()
    };
  }

  async updateDatabaseRecord(request = {}) {
    const source = this.readProjectConfig();
    if (source.backend !== "local") {
      return {
        ok: false,
        error: "客户端内直接编辑数据库目前仅支持本地资料库。"
      };
    }
    const entityType = String(request.entityType || "");
    const record = this.withLocalRepository(source, (repository) => {
      if (entityType === "project") return repository.updateProject(request.record);
      if (entityType === "person") return repository.updatePerson(request.record);
      if (entityType === "news") return repository.updateNews(request.record);
      throw new Error("不支持的资料库记录类型。");
    });
    this.materialIndexCache.clear();
    let snapshot;
    if (entityType === "project" || entityType === "person") {
      const cached = this.stateStore.loadCache(CACHE_KEY)?.value;
      if (cached?.backend === "local") {
        const collectionKey = entityType === "project" ? "projects" : "people";
        const currentItems = Array.isArray(cached[collectionKey]) ? cached[collectionKey] : [];
        const nextItems = currentItems.some((item) => item.recordId === record.recordId)
          ? currentItems.map((item) => item.recordId === record.recordId ? record : item)
          : [record, ...currentItems];
        snapshot = {
          ...cached,
          syncedAt: Date.now(),
          [collectionKey]: nextItems,
          sources: {
            ...(cached.sources || {}),
            [collectionKey]: {
              ...(cached.sources?.[collectionKey] || {}),
              total: nextItems.length
            }
          }
        };
        this.stateStore.saveCache(CACHE_KEY, snapshot);
      }
    }
    return {
      ok: true,
      entityType,
      record,
      snapshot,
      updatedAt: Date.now()
    };
  }

  scheduleDatabaseMaterialization(source, entityType, recordId) {
    const key = `${source.localDatabasePath}:${entityType}:${recordId}`;
    const previous = this.databaseMaterializationQueues.get(key) || Promise.resolve();
    let task;
    task = previous
      .catch(() => undefined)
      .then(() => new Promise((resolve) => setImmediate(resolve)))
      .then(async () => {
        let lastError;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            return this.withLocalRepository(source, (repository) =>
              repository.materializeDatabaseRecord(entityType, recordId)
            );
          } catch (error) {
            lastError = error;
            if (attempt < 2) await this.sleep(25 * (attempt + 1));
          }
        }
        throw lastError;
      })
      .catch(() => null)
      .finally(() => {
        if (this.databaseMaterializationQueues.get(key) === task) {
          this.databaseMaterializationQueues.delete(key);
        }
      });
    this.databaseMaterializationQueues.set(key, task);
    return task;
  }

  async updateDatabaseRecordPatch(request = {}) {
    const source = this.readProjectConfig();
    if (source.backend !== "local") {
      return {
        ok: false,
        error: "客户端内直接编辑数据库目前仅支持本地资料库。"
      };
    }
    const entityType = String(request.entityType || "");
    const result = this.withLocalRepository(source, (repository) =>
      repository.updateDatabaseRecordPatch(request)
    );
    const record = result.record;
    this.materialIndexCache.clear();
    let snapshot;
    if (record && (entityType === "project" || entityType === "person")) {
      const cached = this.stateStore.loadCache(CACHE_KEY)?.value;
      if (cached?.backend === "local") {
        const collectionKey = entityType === "project" ? "projects" : "people";
        const currentItems = Array.isArray(cached[collectionKey]) ? cached[collectionKey] : [];
        const nextItems = currentItems.some((item) => item.recordId === record.recordId)
          ? currentItems.map((item) => item.recordId === record.recordId ? record : item)
          : [record, ...currentItems];
        snapshot = {
          ...cached,
          syncedAt: Date.now(),
          [collectionKey]: nextItems,
          sources: {
            ...(cached.sources || {}),
            [collectionKey]: {
              ...(cached.sources?.[collectionKey] || {}),
              total: nextItems.length
            }
          }
        };
        this.stateStore.saveCache(CACHE_KEY, snapshot);
      }
    }
    if (result.materialization === "pending") {
      this.scheduleDatabaseMaterialization(source, entityType, request.recordId);
    }
    return {
      ok: true,
      entityType,
      record,
      snapshot,
      mutationId: result.mutationId,
      replayed: Boolean(result.replayed),
      materialization: result.materialization,
      updatedAt: Number(record?.updatedAt) || Date.now()
    };
  }

  classifyDatabaseProject(request = {}) {
    const source = this.readProjectConfig();
    if (source.backend !== "local") {
      return {
        ok: false,
        error: "分类审核目前仅支持本地资料库。"
      };
    }
    const result = this.withLocalRepository(source, (repository) =>
      repository.applyProjectClassification(request)
    );
    this.materialIndexCache.clear();
    if (result.record) {
      const cached = this.stateStore.loadCache(CACHE_KEY)?.value;
      if (cached?.backend === "local") {
        const currentItems = Array.isArray(cached.projects) ? cached.projects : [];
        const nextItems = currentItems.some((item) => item.recordId === result.record.recordId)
          ? currentItems.map((item) => item.recordId === result.record.recordId ? result.record : item)
          : [result.record, ...currentItems];
        this.stateStore.saveCache(CACHE_KEY, {
          ...cached,
          syncedAt: Date.now(),
          projects: nextItems,
          sources: {
            ...(cached.sources || {}),
            projects: {
              ...(cached.sources?.projects || {}),
              total: nextItems.length
            }
          }
        });
      }
    }
    return result;
  }

  async sync({ reindex = false } = {}) {
    const plugin = this.findPlugin();
    const projectSource = this.readProjectConfig();
    const health = await this.status(plugin);
    if (projectSource.backend === "local") {
      const previous = this.stateStore.loadCache(CACHE_KEY)?.value;
      const local = await this.syncLocalRepository(projectSource, { reindex: reindex === true });
      const current = this.stateStore.loadCache(CACHE_KEY)?.value;
      // A read may hold a database view from before a concurrent scan or edit.
      // Return the published result as well as retaining it in the cache.
      if (!reindex && current?.backend === "local"
        && current.sources?.projects?.localDatabasePath === projectSource.localDatabasePath
        && current.sources?.projects?.localLibraryDir === projectSource.localLibraryDir
        && Number(current.syncedAt) > (Number(previous?.syncedAt) || 0)) {
        return { ok: true, snapshot: current, updatedAt: current.syncedAt };
      }
      const snapshot = {
        version: 1,
        backend: "local",
        syncedAt: Math.max(Date.now(), (Number(current?.syncedAt) || 0) + 1),
        health,
        sources: {
          projects: {
            name: "本地项目库",
            total: local.projects.length,
            needsNameReview: Number(local.workspaceIndex?.projects?.needsNameReview) || 0,
            localLibraryDir: projectSource.localLibraryDir,
            localDatabasePath: projectSource.localDatabasePath
          },
          people: {
            name: "本地人脉库",
            total: local.people.length
          }
        },
        projects: local.projects,
        people: local.people
      };
      this.materialIndexCache.clear();
      this.stateStore.saveCache(CACHE_KEY, snapshot);
      return { ok: true, snapshot, updatedAt: snapshot.syncedAt };
    }
    const cached = this.loadCache();
    if (!health.lark.ok) {
      return {
        ok: false,
        stale: Boolean(cached.snapshot),
        snapshot: cached.snapshot,
        updatedAt: cached.updatedAt,
        error: describeFeishuSyncError(
          new Error(health.lark.error || "飞书用户身份未就绪。"),
          { hasCache: Boolean(cached.snapshot) }
        )
      };
    }
    let peopleSource;
    let projectRecords;
    let peopleRecords;
    try {
      peopleSource = this.resolvePeopleBase();
      await this.ensureIntakeTimeFields(plugin);
      projectRecords = await this.fetchRecords({
        ...projectSource,
        fieldNames: ["公司名称", "Notes", "领域", "子领域", "进展状态", "项目评级", "城市", "投资机构", "入库时间", "最后更新时间", "链接"]
      });
      peopleRecords = await this.fetchRecords({
        ...peopleSource,
        fieldNames: ["人名", "类型", "所属组织&身份", "进展状态", "评级", "入库时间", "最后联系日期", "城市", "交流文档", "链接"]
      });
    } catch (error) {
      return {
        ok: false,
        stale: Boolean(cached.snapshot),
        snapshot: cached.snapshot,
        updatedAt: cached.updatedAt,
        error: describeFeishuSyncError(error, { hasCache: Boolean(cached.snapshot) })
      };
    }
    const snapshot = {
      version: 1,
      backend: "feishu",
      syncedAt: Date.now(),
      health,
      sources: {
        projects: {
          name: "1.0 项目Watching List",
          total: projectRecords.total,
          localLibraryDir: projectSource.localLibraryDir
        },
        people: {
          name: "1.1 People人际关系管理",
          total: peopleRecords.total
        }
      },
      projects: this.normalizeProjects(projectRecords),
      people: this.normalizePeople(peopleRecords)
    };
    this.stateStore.saveCache(CACHE_KEY, snapshot);
    return { ok: true, snapshot, updatedAt: snapshot.syncedAt };
  }
}

module.exports = {
  DomiIntegration,
  FEISHU_EXTERNAL_SERVICE_DOMAINS,
  classifyPlaudConnectionFailure,
  describeFeishuSyncError,
  isRetryablePlaudReadFailure,
  resolveLarkCliExecutable,
  isRetryableFeishuReadError,
  normalizeTaskLedger,
  parseTaskLedger,
  renderTaskLedger,
  resolveWeeklyNewsTimestamps,
  weeklyNewsContentSignature,
  weeklyNewsHasSubstantiveChange
};
