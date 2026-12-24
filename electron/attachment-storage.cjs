const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { lockArchive } = require("./archive-lock.cjs");

async function lockAttachmentBatch(directory) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { return lockArchive(directory, false); }
    catch (error) {
      if (error.errcode !== 5 || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
  }
}

async function attachmentDigest(file) {
  const hash = createHash("sha256");
  for await (const block of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK })) hash.update(block);
  return hash.digest("hex");
}

async function existingAttachment(directory, name, source) {
  const { size } = await fs.promises.stat(source);
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const names = entries.filter(entry => entry.name !== name && !entry.name.startsWith(".") && entry.isFile()).map(entry => entry.name).sort();
  let digest;
  for (const candidate of [name, ...names]) {
    const file = path.join(directory, candidate);
    const stat = await fs.promises.lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!stat?.isFile() || stat.size !== size) continue;
    digest ??= await attachmentDigest(source);
    if (await attachmentDigest(file) === digest) return file;
  }
  return null;
}

// Import identifiers belong in temporary parent directories, never in the
// user's filename: a downstream archive may legitimately copy basename(path).
async function writeNamedAttachment({ directory, name, staging = false, write, onCreated }) {
  if (!name || path.basename(name) !== name || /[\\/\0]/u.test(name) || [".", ".."].includes(name)) {
    throw new Error("附件名称无效。");
  }
  const parent = staging ? await fs.promises.mkdtemp(path.join(directory, "import-")) : directory;
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  let temporaryDirectory;
  let temporaryPath;
  let published = false;
  try {
    // A failed write may leave partial bytes behind. Keep those bytes inside a
    // private directory we own, then publish the completed file atomically.
    // Keeping it on the destination filesystem makes link() atomic and avoids
    // replacing another import's file or following an existing symlink.
    temporaryDirectory = await fs.promises.mkdtemp(path.join(parent, ".pending-"));
    temporaryPath = path.join(temporaryDirectory, name);
    await write(temporaryPath);
    if (!staging) {
      const existing = await existingAttachment(parent, name, temporaryPath);
      if (existing) return existing;
    }
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const candidate = attempt === 0 ? name : `${stem} (${attempt + 1})${extension}`;
      const target = path.join(parent, candidate);
      try {
        await fs.promises.link(temporaryPath, target);
        published = true;
        onCreated?.(target);
        return target;
      } catch (error) {
        if (error?.code !== "EEXIST" || staging) throw error;
      }
    }
    throw new Error("同名附件过多，请调整文件名后重试。");
  } finally {
    // Delete only our private temporary file. Never remove a target after a
    // failed publication: it may belong to a simultaneous successful import.
    if (temporaryPath) await fs.promises.unlink(temporaryPath).catch(() => undefined);
    if (temporaryDirectory) await fs.promises.rmdir(temporaryDirectory).catch(() => undefined);
    if (staging && !published) await fs.promises.rmdir(parent).catch(() => undefined);
  }
}

async function removeEmptyAttachmentImportDirectory(filePath) {
  const parent = path.dirname(filePath);
  if (path.basename(path.dirname(parent)) === "attachments" && /^import-[A-Za-z0-9]{6}$/u.test(path.basename(parent))) {
    // Non-recursive: a concurrent or unexpected file must never be deleted.
    await fs.promises.rmdir(parent).catch(() => undefined);
  }
}

module.exports = { lockAttachmentBatch, writeNamedAttachment, removeEmptyAttachmentImportDirectory };
