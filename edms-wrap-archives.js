/**
 * Wrap imported archive department folders under a single root folder "Archives".
 * Safe for mixed live/archived trees: only moves fully-archived folders;
 * for mixed folders, clones a path under Archives and relocates archived files only.
 *
 * Run from backend: node edms-wrap-archives.js
 * Env: EDMS_ARCHIVE_USER_ID, EDMS_ARCHIVES_FOLDER_NAME (default Archives)
 */
const knex = require("./config/db");

const ROOT_NAME = process.env.EDMS_ARCHIVES_FOLDER_NAME || "Archives";

const DEPT_NAMES = [
  "Admin",
  "Design and Development",
  "EDMS",
  "HR Management",
  "Microbiology",
  "Procurement and Supply Chain",
  "Production",
  "QMS",
  "Quality Assurance",
  "Quality Control",
  "Regulatory Affairs",
  "Risk Management",
  "Storage and Warehousing",
];

const resolveOwner = async () => {
  if (process.env.EDMS_ARCHIVE_USER_ID) {
    const id = parseInt(process.env.EDMS_ARCHIVE_USER_ID, 10);
    const user = await knex("users").where({ id }).first();
    if (!user) throw new Error(`User ${id} not found`);
    return user;
  }
  const user = await knex("users")
    .whereIn("username", ["suhail", "hussain"])
    .orWhere("role", "super_admin")
    .orderByRaw(
      "CASE WHEN username='suhail' THEN 0 WHEN username='hussain' THEN 1 ELSE 2 END"
    )
    .first();
  if (!user) throw new Error("No owner user found");
  return user;
};

const getOrCreateFolder = async (name, parentId, userId) => {
  let folder = await knex("folders")
    .where({
      name,
      parent_id: parentId || null,
      is_deleted: false,
    })
    .first();
  if (folder) return folder;

  const [id] = await knex("folders").insert({
    name,
    parent_id: parentId || null,
    created_by: userId,
    created_at: new Date(),
    updated_at: new Date(),
    is_deleted: false,
  });
  return knex("folders").where({ id }).first();
};

const loadAllFolders = async () => {
  const rows = await knex("folders")
    .where({ is_deleted: false })
    .select("id", "name", "parent_id", "created_by");
  return new Map(rows.map((r) => [r.id, r]));
};

const collectDescendantIds = (rootId, byId) => {
  const children = new Map();
  for (const f of byId.values()) {
    const key = f.parent_id || null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(f.id);
  }
  const out = new Set([rootId]);
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop();
    for (const child of children.get(id) || []) {
      if (!out.has(child)) {
        out.add(child);
        stack.push(child);
      }
    }
  }
  return out;
};

const subtreeHasLiveFiles = async (folderIds) => {
  const [{ c }] = await knex("files")
    .whereIn("folder_id", [...folderIds])
    .andWhere({ is_deleted: false, is_archived: false })
    .count({ c: "*" });
  return Number(c) > 0;
};

const pathPartsFromFolder = (folderId, byId) => {
  const parts = [];
  let cur = folderId;
  const guard = new Set();
  while (cur && byId.has(cur) && !guard.has(cur)) {
    guard.add(cur);
    const f = byId.get(cur);
    parts.unshift(f.name);
    cur = f.parent_id;
  }
  return parts;
};

const ensurePath = async (parts, parentId, userId, cache) => {
  let current = parentId;
  for (const part of parts) {
    const key = `${current || "root"}::${part}`;
    if (cache.has(key)) {
      current = cache.get(key);
      continue;
    }
    const folder = await getOrCreateFolder(part, current, userId);
    cache.set(key, folder.id);
    current = folder.id;
  }
  return current;
};

(async () => {
  try {
    const owner = await resolveOwner();
    console.log(`Owner: ${owner.username} (id=${owner.id})`);

    const archivesRoot = await getOrCreateFolder(ROOT_NAME, null, owner.id);
    console.log(`Archives root id=${archivesRoot.id}`);

    // If Archives somehow already has a parent, flatten it
    if (archivesRoot.parent_id) {
      await knex("folders")
        .where({ id: archivesRoot.id })
        .update({ parent_id: null, updated_at: new Date() });
    }

    let byId = await loadAllFolders();
    const pathCache = new Map();
    let movedFolders = 0;
    let relocatedFiles = 0;

    for (const dept of DEPT_NAMES) {
      // Find root-level department folders (parent null) OR already under Archives
      const candidates = [...byId.values()].filter(
        (f) => f.name === dept && (f.parent_id == null || f.parent_id === archivesRoot.id)
      );

      // Also catch dept folders that are archive roots via ancestor walk of archived files
      if (candidates.length === 0) {
        const archivedInDept = await knex("files as f")
          .join("folders as d", "f.folder_id", "d.id")
          .where({
            "f.is_archived": true,
            "f.is_deleted": false,
          })
          .where("d.name", dept)
          .select("d.id")
          .limit(1);
        // skip deep match — handled via candidates from root
      }

      for (const folder of candidates) {
        if (folder.id === archivesRoot.id) continue;
        if (folder.parent_id === archivesRoot.id) {
          console.log(`  · ${dept} already under Archives (${folder.id})`);
          continue;
        }

        byId = await loadAllFolders();
        const desc = collectDescendantIds(folder.id, byId);
        const hasLive = await subtreeHasLiveFiles(desc);

        if (!hasLive) {
          await knex("folders")
            .where({ id: folder.id })
            .update({
              parent_id: archivesRoot.id,
              updated_at: new Date(),
            });
          movedFolders += 1;
          console.log(`  ✓ moved folder ${dept} (${folder.id}) → Archives`);
          continue;
        }

        // Mixed tree: relocate archived files only under Archives/{dept}/...
        console.log(
          `  ~ ${dept} (${folder.id}) has live files — cloning archived paths under Archives`
        );

        const archivedFiles = await knex("files")
          .whereIn("folder_id", [...desc])
          .andWhere({ is_archived: true, is_deleted: false })
          .select("id", "folder_id", "name");

        byId = await loadAllFolders();
        for (const file of archivedFiles) {
          const fullParts = pathPartsFromFolder(file.folder_id, byId);
          // Drop leading dept if present; rebuild under Archives/dept/...
          let relative = fullParts;
          if (relative[0] === dept) relative = relative.slice(1);
          if (relative[0] === ROOT_NAME) {
            // already under archives path somehow
            continue;
          }
          const targetFolderId = await ensurePath(
            [dept, ...relative],
            archivesRoot.id,
            owner.id,
            pathCache
          );
          if (targetFolderId !== file.folder_id) {
            await knex("files")
              .where({ id: file.id })
              .update({ folder_id: targetFolderId, updated_at: new Date() });
            relocatedFiles += 1;
          }
        }
        console.log(
          `    relocated ${archivedFiles.length} archived files for ${dept}`
        );
      }
    }

    // Also catch archived files whose top ancestor is a DEPT but not yet under Archives
    byId = await loadAllFolders();
    const archived = await knex("files")
      .where({ is_archived: true, is_deleted: false })
      .whereNotNull("folder_id")
      .select("id", "folder_id", "name");

    for (const file of archived) {
      const parts = pathPartsFromFolder(file.folder_id, byId);
      if (parts[0] === ROOT_NAME) continue;
      if (!DEPT_NAMES.includes(parts[0])) continue;

      const dept = parts[0];
      const relative = parts.slice(1);
      const targetFolderId = await ensurePath(
        [dept, ...relative],
        archivesRoot.id,
        owner.id,
        pathCache
      );
      if (targetFolderId !== file.folder_id) {
        await knex("files")
          .where({ id: file.id })
          .update({ folder_id: targetFolderId, updated_at: new Date() });
        relocatedFiles += 1;
      }
    }

    // Verify archive root view
    const { getArchivedFoldersByParent } = require("./services/folderService");
    const roots = await getArchivedFoldersByParent(
      owner.id,
      owner.role,
      null
    );
    console.log("\n=== DONE ===");
    console.log({
      movedFolders,
      relocatedFiles,
      archiveRootFolders: roots.map((f) => f.name),
    });
  } catch (e) {
    console.error("WRAP_FAILED", e);
    process.exitCode = 1;
  } finally {
    await knex.destroy();
  }
})();
