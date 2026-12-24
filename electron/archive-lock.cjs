const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

// Both the desktop and standalone plugin use this OS-released, per-directory
// lock. Keep it outside the synced archive and hold it through batch rollback.
function lockArchive(directory, waitMs) {
  const root = path.join(os.homedir(), ".domi", "locks", "archive-attachments");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = createHash("sha256").update(fs.realpathSync.native(directory)).digest("hex");
  const db = new DatabaseSync(path.join(root, key + ".sqlite"));
  try {
    db.exec(waitMs ? "PRAGMA busy_timeout=60000" : "PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
    return () => db.close();
  } catch (error) {
    db.close();
    throw error;
  }
}
module.exports = { lockArchive };
