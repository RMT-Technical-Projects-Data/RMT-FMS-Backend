/**
 * Import Archives.zip into EDMS Archive screen.
 * - Strips top-level "Archive/" prefix
 * - Creates folder tree
 * - Uploads files to S3
 * - Inserts DB rows with is_archived=true
 *
 * Usage (from backend cwd):
 *   node edms-import-archives.js [path-to-Archives.zip]
 *
 * Env:
 *   EDMS_ARCHIVE_USER_ID   optional explicit owner user id
 *   EDMS_ARCHIVE_CLEAR=1   clear existing archived (non-deleted) files first
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const knex = require("./config/db");
const { uploadFileToS3 } = require("./services/s3Service");

const ZIP_PATH =
  process.argv[2] ||
  process.env.EDMS_ARCHIVE_ZIP ||
  path.resolve(__dirname, "../../Archives.zip");

const EXTRACT_DIR =
  process.env.EDMS_ARCHIVE_EXTRACT ||
  path.join(require("os").tmpdir(), `edms-archives-import-${Date.now()}`);

const CLEAR = process.env.EDMS_ARCHIVE_CLEAR === "1";

const mimeOf = (fileName) => {
  const ext = path.extname(fileName).toLowerCase();
  const map = {
    ".pdf": "application/pdf",
    ".xlsx":
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xls": "application/vnd.ms-excel",
    ".doc": "application/msword",
    ".docx":
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".txt": "text/plain",
  };
  return map[ext] || "application/octet-stream";
};

const ensureExtracted = (zipPath, outDir) => {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`ZIP not found: ${zipPath}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`Extracting:\n  ${zipPath}\n→ ${outDir}`);

  // Prefer PowerShell Expand-Archive on Windows; unzip on Linux.
  if (process.platform === "win32") {
    const ps = `
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $zip = [System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(
        zipPath
      )})
      foreach ($entry in $zip.Entries) {
        $name = $entry.FullName -replace '[\\\\]+','/'
        if ($name.EndsWith('/')) { continue }
        $dest = Join-Path ${JSON.stringify(outDir)} ($name -replace '/','\\')
        $dir = Split-Path $dest -Parent
        if (!(Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
      }
      $zip.Dispose()
      Write-Host "EXTRACT_OK"
    `;
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", ps],
      { stdio: "inherit" }
    );
  } else {
    execFileSync("unzip", ["-o", "-q", zipPath, "-d", outDir], {
      stdio: "inherit",
    });
  }
};

const walkFiles = (dir) => {
  const out = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && st.size > 0) out.push(full);
    }
  };
  walk(dir);
  return out;
};

const resolveOwner = async () => {
  if (process.env.EDMS_ARCHIVE_USER_ID) {
    const id = parseInt(process.env.EDMS_ARCHIVE_USER_ID, 10);
    const user = await knex("users").where({ id }).first();
    if (!user) throw new Error(`User id ${id} not found`);
    return user;
  }
  const preferred = await knex("users")
    .whereIn("username", ["suhail", "hussain"])
    .orWhere("role", "super_admin")
    .orderByRaw(
      "CASE WHEN username='suhail' THEN 0 WHEN username='hussain' THEN 1 WHEN role='super_admin' THEN 2 ELSE 3 END"
    )
    .first();
  if (!preferred) throw new Error("No suitable owner user found");
  return preferred;
};

const getOrCreateFolder = async (name, parentId, userId, cache) => {
  const key = `${parentId || "root"}::${name}`;
  if (cache.has(key)) return cache.get(key);

  let folder = await knex("folders")
    .where({
      name,
      parent_id: parentId || null,
      created_by: userId,
      is_deleted: false,
    })
    .first();

  if (!folder) {
    // Also reuse another user's same-path folder if present (shared tree)
    folder = await knex("folders")
      .where({
        name,
        parent_id: parentId || null,
        is_deleted: false,
      })
      .first();
  }

  if (!folder) {
    const [id] = await knex("folders").insert({
      name,
      parent_id: parentId || null,
      created_by: userId,
      created_at: new Date(),
      updated_at: new Date(),
      is_deleted: false,
    });
    folder = await knex("folders").where({ id }).first();
    console.log(`  + folder [${id}] ${name} (parent=${parentId || "root"})`);
  }

  cache.set(key, folder.id);
  return folder.id;
};

const ensureFolderPath = async (parts, userId, cache) => {
  let parentId = null;
  for (const part of parts) {
    if (!part) continue;
    parentId = await getOrCreateFolder(part, parentId, userId, cache);
  }
  return parentId;
};

const clearArchived = async (userId) => {
  const rows = await knex("files")
    .where({ is_archived: true, is_deleted: false })
    .select("id", "name");
  if (!rows.length) {
    console.log("No existing archived files to clear");
    return;
  }
  await knex("files")
    .where({ is_archived: true, is_deleted: false })
    .update({
      is_deleted: true,
      deleted_at: new Date(),
      updated_at: new Date(),
    });
  console.log(`Cleared ${rows.length} existing archived files → trash`);
};

(async () => {
  try {
    console.log("ZIP:", ZIP_PATH);
    const owner = await resolveOwner();
    console.log(`Owner: ${owner.username} (id=${owner.id}, role=${owner.role})`);

    if (CLEAR) {
      await clearArchived(owner.id);
    }

    ensureExtracted(ZIP_PATH, EXTRACT_DIR);

    // Find content root: EXTRACT_DIR/Archive/... or EXTRACT_DIR/...
    let contentRoot = path.join(EXTRACT_DIR, "Archive");
    if (!fs.existsSync(contentRoot)) {
      contentRoot = EXTRACT_DIR;
    }
    console.log("Content root:", contentRoot);

    const files = walkFiles(contentRoot);
    console.log(`Found ${files.length} files`);

    const folderCache = new Map();
    let ok = 0;
    let skipped = 0;
    const errors = [];

    for (const abs of files) {
      const rel = path.relative(contentRoot, abs).split(path.sep).join("/");
      const parts = rel.split("/").filter(Boolean);
      const fileName = parts.pop();
      if (!fileName) continue;

      try {
        const folderId = parts.length
          ? await ensureFolderPath(parts, owner.id, folderCache)
          : null;

        const existing = await knex("files")
          .where({
            name: fileName,
            folder_id: folderId || null,
            created_by: owner.id,
            is_deleted: false,
            is_archived: true,
          })
          .first();

        if (existing) {
          skipped += 1;
          continue;
        }

        const size = fs.statSync(abs).size;
        const mime = mimeOf(fileName);
        const folderPath = folderId ? `${folderId}/` : "root/";
        const s3Key = `UserUploads/${owner.id}/${folderPath}${fileName}`;

        await uploadFileToS3(abs, s3Key, mime);

        const now = new Date();
        const [fileId] = await knex("files").insert({
          name: fileName,
          original_name: fileName,
          folder_id: folderId || null,
          file_path: s3Key,
          file_url: `/api/files/0/download`,
          mime_type: mime,
          size,
          created_by: owner.id,
          created_at: now,
          updated_at: now,
          is_archived: true,
          archived_at: now,
          is_deleted: false,
          stamp_confirmed: true,
          has_master_stamp: false,
        });
        await knex("files")
          .where({ id: fileId })
          .update({ file_url: `/api/files/${fileId}/download` });

        ok += 1;
        if (ok % 20 === 0 || ok === files.length) {
          console.log(`  ✓ [${ok}/${files.length}] ${rel}`);
        }
      } catch (err) {
        errors.push({ rel, error: err.message });
        console.warn(`  ✗ ${rel}: ${err.message}`);
      }
    }

    console.log("\n=== DONE ===");
    console.log({ ok, skipped, errors: errors.length, owner: owner.username });
    if (errors.length) console.log(JSON.stringify(errors.slice(0, 20), null, 2));

    // Cleanup extract dir
    try {
      fs.rmSync(EXTRACT_DIR, { recursive: true, force: true });
      console.log("Cleaned extract dir");
    } catch (e) {
      console.warn("Could not clean extract dir:", e.message);
    }
  } catch (e) {
    console.error("IMPORT_FAILED", e);
    process.exitCode = 1;
  } finally {
    await knex.destroy();
  }
})();
