"use strict";
// Shared by the CLI and Electron. The SQLite commit is the local success
// boundary. "synced" means the sync-folder bytes were read back, not a
// promise that a cloud service has already uploaded them.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { acquireProcessLock } = require("./process-lock.cjs");
const TODO = "0.待办事项.md";
const RECEIPT = ".domi-todo-last-run.json";
const hash = value => createHash("sha256").update(value).digest("hex");
const support = () => path.join(os.homedir(), "Library", "Application Support", "domi");
const home = root => path.join(support(), "local-mirror-v1", hash(path.resolve(root).normalize("NFC")));
const store = root => path.join(home(root), "documents.sqlite3");
function enabled(root) {
  if (!root || !path.isAbsolute(root)) return false;
  if (/\/(?:Library\/(?:CloudStorage|Mobile Documents)|OneDrive(?:[- ][^/]*)?)(?:\/|$)/i.test(root)) return true;
  // Ordinary configured Mac libraries also use the local ledger. Leave
  // standalone file utilities and unconfigured workspaces untouched.
  if (fs.existsSync(store(root))) return true;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(support(), "domi-plugin-config.json"), "utf8"));
    return cfg.storageBackend !== "feishu" && !!cfg.localRepositoryDir &&
      path.resolve(cfg.localRepositoryDir) === path.resolve(root);
  } catch { return false; }
}
function key(root, file) {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !/\.md$/i.test(rel)
    || rel.split(path.sep).some(p => p.startsWith("."))) throw Error("不支持的本地文档路径。");
  return rel;
}
function open(root, fn) {
  const dir = home(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(store(root));
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    db.exec("CREATE TABLE IF NOT EXISTS files (name TEXT PRIMARY KEY, content TEXT NOT NULL, digest TEXT NOT NULL, base TEXT, revision INTEGER NOT NULL, mtime REAL NOT NULL, receipt TEXT, stamp TEXT, state TEXT NOT NULL, tries INTEGER DEFAULT 0, retry INTEGER DEFAULT 0)");
    return fn(db);
  } finally { db.close(); }
}
function checked(row) {
  if (row && hash(row.content) !== row.digest) throw Error("本地文档校验失败，已停止覆盖。");
  return row;
}
function lookup(root, file) {
  if (!fs.existsSync(store(root))) return null;
  const name = key(root, file);
  return open(root, db => checked(db.prepare("SELECT * FROM files WHERE name=?").get(name)) || null);
}
function physical(root, name, mkdir = false) {
  const base = path.resolve(root);
  const target = path.join(base, name);
  if (name !== RECEIPT && key(base, target) !== name) throw Error("资料路径已变化。");
  let directory = base;
  for (const part of ["", ...name.split(path.sep).slice(0, -1)]) {
    directory = path.join(directory, part);
    if (mkdir && part && !fs.existsSync(directory)) fs.mkdirSync(directory, {mode:0o700});
    if (!fs.lstatSync(directory).isDirectory()) throw Error("资料目录无效，已暂停导出。");
  }
  return target;
}
function stamp(st) { return [st.ino,st.size,st.mtimeMs,st.ctimeMs].join("/"); }
function disk(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  if (!st.isFile() || st.size > 16 * 1024 * 1024) throw Error("文档类型或大小异常，已保留原文件。");
  const bytes = fs.readFileSync(file);
  const content = bytes.toString("utf8");
  if (!Buffer.from(content).equals(bytes)) throw Error("文档编码异常，已保留原文件。");
  return { content, stamp:stamp(st), digest:hash(bytes), mtime:st.mtimeMs, size:st.size, ino:st.ino, mode:st.mode };
}
// An unreadable first import is never interpreted as an empty document.
function read(root, file, validate, { create = false } = {}) {
  const name = key(root, file);
  const saved = lookup(root, file);
  if (saved) return saved;
  let remote;
  try { remote = disk(physical(root, name)); }
  catch (e) {
    if (e.code === "ENOENT" && create && name !== TODO) remote = null;
    else throw e;
  }
  if (!remote) {
    if (create && name !== TODO) return null;
    throw Error("尚无本机版本，请先恢复资料库中的原文档。");
  }
  validate?.(remote.content);
  let receipt = null;
  if (name === TODO) {
    try {
      const r = JSON.parse(disk(physical(root, RECEIPT)).content);
      if (r.verified === true && r.documentSha256 === remote.digest) receipt = JSON.stringify(r);
    } catch { /* an old receipt is optional */ }
  }
  open(root, db => db.prepare("INSERT OR IGNORE INTO files(name,content,digest,base,revision,mtime,receipt,stamp,state) VALUES(?,?,?,?,1,?,?,?,'synced')")
    .run(name,remote.content,remote.digest,remote.digest,remote.mtime,receipt,remote.stamp));
  return lookup(root, file);
}
function save(root, file, content, expected, receipt = null, defer = false) {
  const name = key(root,file);
  if (typeof content !== "string" || Buffer.byteLength(content) > 16*1024*1024) throw Error("文档内容或大小异常。");
  const digest = hash(content);
  if (receipt && (name !== TODO || !receipt.verified || receipt.documentSha256 !== digest)) throw Error("待办回执不匹配。");
  const result = open(root, db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = checked(db.prepare("SELECT * FROM files WHERE name=?").get(name));
      if ((current?.digest ?? null) !== expected || (!current && name === TODO))
        throw Object.assign(Error("文档已更新，请重新读取后再保存。"), {code:"ESTALE"});
      if (current?.state === "conflict") throw Object.assign(Error("本机和同步目录都已修改，请先核对两个版本。"),{code:"ESTALE"});
      if (current?.digest !== digest || receipt) {
        db.prepare("INSERT INTO files(name,content,digest,revision,mtime,receipt,state) VALUES(?,?,?,1,?,?,'pending') ON CONFLICT(name) DO UPDATE SET content=excluded.content,digest=excluded.digest,revision=revision+1,mtime=excluded.mtime,receipt=excluded.receipt,state='pending',tries=0,retry=0")
          .run(name,content,digest,Math.max(Date.now(),(current?.mtime || 0)+2),receipt ? JSON.stringify(receipt):null);
      }
      const row = checked(db.prepare("SELECT * FROM files WHERE name=?").get(name));
      db.exec("COMMIT");
      return row;
    } catch(e) { db.exec("ROLLBACK"); throw e; }
  });
  if (!defer && result.state === "pending") kick(root);
  return result;
}
function publish(target, content, previous) {
  const tmp = path.join(path.dirname(target), ".domi-" + randomUUID() + ".tmp");
  try {
    const fd = fs.openSync(tmp, "wx", previous ? previous.mode & 0o777 : 0o600);
    try { fs.writeFileSync(fd,content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (previous) {
      const latest = disk(target);
      if (latest?.digest !== previous.digest || latest.ino !== previous.ino) throw Error("同步目标已变化。");
      fs.renameSync(tmp,target);
    } else {
      // Never replace a file created concurrently by a different device.
      try { fs.linkSync(tmp,target); }
      catch (error) {
        if (!["ENOTSUP","EPERM","EXDEV","EOPNOTSUPP"].includes(error.code)) throw error;
        fs.copyFileSync(tmp,target,fs.constants.COPYFILE_EXCL);
      }
    }
    if (disk(target)?.digest !== hash(content)) throw Error("同步目录回读未通过。");
  } finally { fs.rmSync(tmp,{force:true}); }
}
function syncOne(root, row, db) {
  checked(row);
  const target = physical(root,row.name,row.base === null);
  const remote = disk(target);
  if (remote?.digest !== row.digest) {
    if ((remote?.digest ?? null) !== row.base) {
      db.prepare("UPDATE files SET state='conflict',retry=? WHERE name=? AND revision=?").run(Date.now()+300000,row.name,row.revision);
      return "conflict";
    }
    publish(target,row.content,remote);
  }
  // A newer local edit may have arrived during I/O. Advance only its base,
  // never clear its queued revision.
  db.prepare("UPDATE files SET base=? WHERE name=?").run(row.digest,row.name);
  if (row.receipt) {
    const file = physical(root, RECEIPT);
    const prior = disk(file);
    if (prior?.digest !== hash(row.receipt)) publish(file,row.receipt,prior);
  }
  const verified = disk(target);
  if (verified?.digest !== row.digest) throw Error("同步目标已变化。");
  db.prepare("UPDATE files SET state='synced',stamp=?,tries=0,retry=0 WHERE name=? AND revision=?").run(verified.stamp,row.name,row.revision);
  return "synced";
}
// Reconcile clean files only in the worker, never on a hot read. If a
// writer races a remote edit the revision guard leaves its base intact;
// the next export then reports a conflict instead of losing either edit.
function refresh(root, db, validateTodo) {
  if (!validateTodo) return;
  for (const row of db.prepare("SELECT name,digest,revision,stamp FROM files WHERE state='synced'").all()) {
    try {
      const file = physical(root,row.name);
      const stat = fs.lstatSync(file);
      if (stamp(stat) === row.stamp || !stat.isFile() || !stat.size || (stat.blocks === 0 && process.platform === "darwin")) continue;
      const remote = disk(file);
      if (!remote) continue;
      if (remote.digest === row.digest) {
        db.prepare("UPDATE files SET stamp=? WHERE name=? AND revision=?").run(remote.stamp,row.name,row.revision);
        continue;
      }
      let receipt = null;
      if (row.name === TODO) {
        if (!validateTodo(remote.content)) continue;
        try {
          const r = JSON.parse(disk(physical(root,RECEIPT)).content);
          if (r.verified && r.documentSha256 === remote.digest) receipt = JSON.stringify(r);
        } catch { /* a manual edit may not have a receipt */ }
      }
      db.prepare("UPDATE files SET content=?,digest=?,base=?,stamp=?,mtime=MAX(mtime+2,?),receipt=?,revision=revision+1 WHERE name=? AND state='synced' AND revision=?")
        .run(remote.content,remote.digest,remote.digest,remote.stamp,remote.mtime,receipt,row.name,row.revision);
    } catch { /* keep last good version while offline */ }
  }
}
function flush(root, force = false, validateTodo) {
  const counts = { synced:0, pending:0, conflict:0 };
  if (!fs.existsSync(store(root))) return counts;
  const release = acquireProcessLock(path.join(home(root),"export.lock"));
  try {
    open(root, db => {
      const ready = db.prepare("SELECT name FROM files WHERE state!='synced' AND retry<=? ORDER BY retry LIMIT 32").all(force ? Number.MAX_SAFE_INTEGER : Date.now());
      for (const item of ready) {
        const row = db.prepare("SELECT * FROM files WHERE name=?").get(item.name);
        try { counts[syncOne(root,row,db)]++; }
        catch {
          const delay = Math.min(3600000, 15000 * 2 ** Math.min(row.tries,8));
          db.prepare("UPDATE files SET tries=tries+1,retry=? WHERE name=? AND revision=?").run(Date.now()+delay,row.name,row.revision);
          counts.pending++;
        }
      }
      refresh(root,db,validateTodo);
    });
  } finally { release(); }
  return counts;
}
function snapshot(root,target) {
  if (!fs.existsSync(store(root))) return false;
  open(root,db=>db.prepare("VACUUM INTO ?").run(target));
  fs.chmodSync(target,0o600);
  const { DatabaseSync } = require("node:sqlite");
  const copy = new DatabaseSync(target,{readOnly:true});
  try {
    if (copy.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw Error("本机文档备份校验失败。");
  } finally { copy.close(); }
  return true;
}
function status(root) {
  if (!fs.existsSync(store(root))) return {pending:0,conflict:0};
  return open(root, db => Object.fromEntries([["pending",0],["conflict",0],...db.prepare("SELECT state,count(*) AS n FROM files WHERE state!='synced' GROUP BY state").all().map(x=>[x.state,x.n])]));
}
function kick(root, reconcile = false) {
  try {
    if (!fs.existsSync(store(root)) || !reconcile && !open(root, db => db.prepare("SELECT 1 FROM files WHERE state!='synced' AND retry<=? LIMIT 1").get(Date.now()))) return;
    if (process.versions.electron) {
      const { Worker } = require("node:worker_threads");
      const worker = new Worker(__filename,{workerData:{domiExport:root,reconcile}});
      worker.on("error",()=>{}); worker.unref();
    } else {
      const child = require("node:child_process").spawn(process.execPath,[__filename,"flush",root,reconcile ? "refresh" : "push"],{detached:true,stdio:"ignore"});
      child.on("error",()=>{}); child.unref();
    }
  } catch { /* durable queue, retried by the next scheduled check */ }
}
const job = require("node:worker_threads").workerData?.domiExport;
if (job || (require.main === module && process.argv[2] === "flush")) {
  try {
    const reconcile = job ? require("node:worker_threads").workerData.reconcile : process.argv[4] === "refresh";
    const valid = content => job
      ? require("./domi-integration.cjs").parseTaskLedger(content).found
      : require("../skills/todo/scripts/todo-ledger.js").parseLedgerDocument(content).found;
    flush(job || process.argv[3],false,reconcile ? valid : null);
  } catch { process.exitCode=1; }
}
module.exports = { enabled, read, lookup, save, flush, status, snapshot, kick, hash, TODO };
