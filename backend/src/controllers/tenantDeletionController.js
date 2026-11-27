const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { databaseEngine } = require('../postgres');
const storage = require('../services/fileStorageService');

function preview(impact) {
  const confirmation = createHash('sha256').update(JSON.stringify(impact)).digest('hex');
  return { ...impact, confirmation };
}

async function cleanFiles(id, references) {
  const keys = new Set();
  for (const row of references) {
    const license = row.details || row;
    for (const key of [row.storageKey, license.licenseFile?.blobPath, license.mobileAppFile?.blobPath]) {
      if (key) keys.add(key);
    }
    for (const value of Object.values(row.customFields || {})) {
      if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value?.id || '')) keys.add(`work-fields/${id}/${value.id}`);
    }
  }
  let failed = 0;
  for (const key of keys) {
    try {
      await storage.deleteFile(key);
    } catch (error) {
      failed += 1;
      console.error('[tenant-deletion] File cleanup failed', { tenantId: id, storageKey: key, code: error.code });
    }
  }
  return failed;
}

function handle(remove) {
  return async (req, res, next) => {
    const rawId = req.params.id;
    if (!mongoose.isObjectIdOrHexString(rawId)) return res.status(400).json({ error: 'Invalid tenant ID.' });
    const id = rawId.toLowerCase();
    const confirmation = req.body?.confirmation;
    if (remove && (typeof confirmation !== 'string' || !/^[a-f\d]{64}$/.test(confirmation))) {
      return res.status(400).json({ error: 'Review the tenant deletion before confirming.' });
    }
    try {
      const store = databaseEngine() === 'postgresql'
        ? require('../repositories/postgres/tenantDeletion')
        : require('../repositories/tenantDeletion');
      const result = await store.inspectOrDelete(id, remove ? (impact) => preview(impact).confirmation === confirmation : null);
      if (!result) return res.status(404).json({ error: 'Tenant not found' });
      if (!remove) return res.json(preview(result.impact));
      if (!result.files) {
        return res.status(409).json({ error: 'The deletion summary changed.', impact: preview(result.impact) });
      }
      req.securityAudit = { action: 'tenant.deleted', tenantId: id, changes: result.impact.counts };
      const failedFiles = await cleanFiles(id, result.files);
      return res.json({ failedFiles });
    } catch (error) {
      if (error.code === 20 && databaseEngine() !== 'postgresql') {
        return res.status(503).json({ error: 'Tenant deletion requires MongoDB transaction support.' });
      }
      return next(error);
    }
  };
}

exports.preview = handle(false);
exports.remove = handle(true);
