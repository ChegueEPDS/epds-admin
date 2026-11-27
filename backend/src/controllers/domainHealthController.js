const { requestLanguage } = require('../services/uiLanguage');
const dns = require('dns').promises;
const DomainMonitor = require('../models/domainMonitor');
const DomainHealthCheck = require('../models/domainHealthCheck');
const Tenant = require('../models/tenant');
const { databaseEngine } = require('../postgres');
const tenantRepository = require('../repositories/postgres/tenantRepository');
const domainHealthRepository = require('../repositories/postgres/domainHealthRepository');
const { getDomainPageSpeedOverview, storeDomainPageSpeedScan } = require('../services/pageSpeedService');
const { queueSnapshotRebuild } = require('../services/domainStatusReadModelService');
const { sanitizeCustomerReport } = require('../services/domainCustomerReportService');
const { generatePublicStatusPdf } = require('../services/domainStatusPdfService');
const {
  normalizeBaseUrl,
  assertPublicUrl,
  buildDomainList,
  buildPublicStatusReport,
  getDomainStatusDetails,
  domainScopeQuery,
  getDomainMonitorRuntime,
  ownerSlug,
  presentDomain,
  runDomainCheck,
  summarizeRecentChecks
} = require('../services/domainMonitorService');

function normalizeDomain(input) {
  const raw = String(input || '').trim().toLowerCase();
  return raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
}

function status(ok, warning = false) {
  if (ok) return 'ok';
  return warning ? 'warning' : 'error';
}

function normalizeOwner(input) {
  const raw = String(input || '').trim();
  return DomainMonitor.owners.find((owner) => owner.toLowerCase() === raw.toLowerCase()) || null;
}

function isSuperAdmin(req) {
  return req.role === 'SuperAdmin';
}

async function tenantForDomain(req) {
  if (!isSuperAdmin(req)) {
    if (!req.scope?.tenantId) return null;
    return databaseEngine() === 'postgresql' ? tenantRepository.findById(req.scope.tenantId) : Tenant.findById(req.scope.tenantId);
  }
  const tenantId = String(req.body?.tenantId || '').trim();
  if (!tenantId) return null;
  return databaseEngine() === 'postgresql' ? tenantRepository.findById(tenantId) : Tenant.findById(tenantId);
}

function defaultOwnerForTenant(tenant) {
  if (tenant?.name === 'exnb-exva') return 'ExNB';
  return String(tenant?.displayName || tenant?.name || 'EPDS').trim() || 'EPDS';
}

function ownerForTenant(tenant, input) {
  if (tenant?.name !== 'exnb-exva') return defaultOwnerForTenant(tenant);
  return normalizeOwner(input) || defaultOwnerForTenant(tenant);
}

async function populateDomainTenant(domain) {
  if (databaseEngine() === 'postgresql') return domain;
  await domain.populate('tenantId', 'name displayName shortName');
  return domain;
}

async function ownerFromSlug(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw || raw === 'all') return 'All';
  const staticOwner = DomainMonitor.owners.find((owner) => ownerSlug(owner) === raw);
  if (staticOwner) return staticOwner;
  const owners = databaseEngine() === 'postgresql' ? await domainHealthRepository.distinctOwners() : await DomainMonitor.distinct('owner');
  return owners.find((owner) => ownerSlug(owner) === raw) || null;
}

function boundedNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.round(number), min), max);
}

function normalizeCheckPath(input) {
  const raw = String(input || '').trim();
  if (!raw || raw === '/') return '';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

function normalizeHealthConfig(input = {}) {
  const expectedStatusMin = boundedNumber(input.expectedStatusMin, 200, 100, 599);
  const expectedStatusMax = boundedNumber(input.expectedStatusMax, 399, expectedStatusMin, 599);
  const warningResponseMs = boundedNumber(input.warningResponseMs, 2500, 100, 60000);
  const errorResponseMs = boundedNumber(input.errorResponseMs, 10000, warningResponseMs, 120000);

  return {
    checkPath: normalizeCheckPath(input.checkPath),
    expectedStatusMin,
    expectedStatusMax,
    timeoutMs: boundedNumber(input.timeoutMs, 10000, 1000, 120000),
    warningResponseMs,
    errorResponseMs,
    followRedirects: input.followRedirects !== false,
    tlsWarningDays: boundedNumber(input.tlsWarningDays, 30, 1, 365)
  };
}

exports.checkDomainHealth = async (req, res) => {
  const domain = normalizeDomain(req.query.domain);
  const selector = String(req.query.selector || 'default').trim().toLowerCase();
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
    return res.status(400).json({ error: 'Valid domain is required' });
  }

  const result = {
    domain,
    checkedAt: new Date().toISOString(),
    records: {}
  };

  const checks = await Promise.allSettled([
    dns.resolveMx(domain),
    dns.resolveTxt(domain),
    dns.resolveTxt(`_dmarc.${domain}`),
    selector ? dns.resolveTxt(`${selector}._domainkey.${domain}`) : Promise.resolve([])
  ]);

  const mx = checks[0].status === 'fulfilled' ? checks[0].value : [];
  const txt = checks[1].status === 'fulfilled' ? checks[1].value.map((r) => r.join('')) : [];
  const dmarc = checks[2].status === 'fulfilled' ? checks[2].value.map((r) => r.join('')) : [];
  const dkim = checks[3].status === 'fulfilled' ? checks[3].value.map((r) => r.join('')) : [];
  const spf = txt.filter((value) => /^v=spf1\b/i.test(value));
  const dmarcPolicy = dmarc.find((value) => /^v=dmarc1\b/i.test(value)) || '';

  result.records.mx = { status: status(mx.length > 0), values: mx.sort((a, b) => a.priority - b.priority) };
  result.records.spf = { status: status(spf.length === 1, spf.length > 1), values: spf };
  result.records.dmarc = {
    status: status(Boolean(dmarcPolicy && /;\s*p=(quarantine|reject)\b/i.test(dmarcPolicy)), Boolean(dmarcPolicy)),
    values: dmarc
  };
  result.records.dkim = {
    status: status(dkim.some((value) => /^v=dkim1\b/i.test(value)), true),
    selector,
    values: dkim
  };

  result.summary = Object.values(result.records).every((record) => record.status === 'ok')
    ? 'ok'
    : Object.values(result.records).some((record) => record.status === 'error')
      ? 'error'
      : 'warning';

  return res.json(result);
};

exports.listDomains = async (req, res, next) => {
  try {
    const domains = await buildDomainList(req.scope);
    return res.json({ domains, monitor: getDomainMonitorRuntime() });
  } catch (err) {
    return next(err);
  }
};

exports.createDomain = async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    const normalizedUrl = normalizeBaseUrl(req.body?.baseUrl);
    const tenant = await tenantForDomain(req);
    const owner = isSuperAdmin(req) ? ownerForTenant(tenant, req.body?.owner) : defaultOwnerForTenant(tenant);

    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (!tenant) return res.status(400).json({ error: 'Valid tenant owner is required' });
    if (!owner) return res.status(400).json({ error: 'Valid owner badge is required' });
    await assertPublicUrl(normalizedUrl);

    const payload = {
      name,
      baseUrl: normalizedUrl,
      normalizedUrl,
      owner,
      tenantId: tenant._id || tenant.id,
      enabled: req.body?.enabled !== false,
      healthConfig: normalizeHealthConfig(req.body?.healthConfig),
      createdBy: req.userId
    };
    const domain = databaseEngine() === 'postgresql'
      ? await domainHealthRepository.saveMonitor(payload)
      : await DomainMonitor.create(payload);

    if (domain.enabled) await runDomainCheck(domain);
    void queueSnapshotRebuild(owner);
    void queueSnapshotRebuild('all');
    const summary = await summarizeRecentChecks(domain._id);
    return res.status(201).json({ domain: presentDomain(await populateDomainTenant(domain), summary) });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: 'Domain URL already exists' });
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
};

exports.updateDomain = async (req, res, next) => {
  try {
    const domain = databaseEngine() === 'postgresql'
      ? await domainHealthRepository.findMonitor(req.params.id, { tenantId: req.scope?.tenantId || null, all: isSuperAdmin(req) })
      : await DomainMonitor.findOne({ _id: req.params.id, ...domainScopeQuery(req.scope) });
    if (!domain) return res.status(404).json({ error: 'Domain not found' });
    const previousOwner = domain.owner;

    if (Object.prototype.hasOwnProperty.call(req.body, 'name')) {
      const name = String(req.body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Name is required' });
      domain.name = name;
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'baseUrl')) {
      const normalizedUrl = normalizeBaseUrl(req.body.baseUrl);
      await assertPublicUrl(normalizedUrl);
      domain.baseUrl = normalizedUrl;
      domain.normalizedUrl = normalizedUrl;
    }

    let selectedTenant = null;
    if (isSuperAdmin(req) && Object.prototype.hasOwnProperty.call(req.body, 'tenantId')) {
      const tenantId = String(req.body.tenantId || '').trim();
      if (domain.lastCheckedAt && String(domain.tenantId?._id || domain.tenantId) !== tenantId) return res.status(409).json({ error: 'A monitored service with measurement history cannot be moved between customers. Archive it and create a separate service for the new customer.' });
      if (!tenantId) return res.status(400).json({ error: 'Valid tenant owner is required' });
      const tenant = databaseEngine() === 'postgresql' ? await tenantRepository.findById(tenantId) : await Tenant.findById(tenantId);
      if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
      domain.tenantId = tenant._id || tenant.id;
      selectedTenant = tenant;
    }

    if (isSuperAdmin(req) && (selectedTenant || Object.prototype.hasOwnProperty.call(req.body, 'owner'))) {
      const tenant = selectedTenant || (databaseEngine() === 'postgresql'
        ? await tenantRepository.findById(domain.tenantId?._id || domain.tenantId)
        : await Tenant.findById(domain.tenantId));
      const owner = ownerForTenant(tenant, req.body.owner);
      if (!owner) return res.status(400).json({ error: 'Valid owner badge is required' });
      domain.owner = owner;
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'enabled')) {
      domain.enabled = req.body.enabled !== false;
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'healthConfig')) {
      domain.healthConfig = normalizeHealthConfig(req.body.healthConfig);
    }

    domain.updatedBy = req.userId;
    if (databaseEngine() === 'postgresql') await domainHealthRepository.saveMonitor(domain);
    else await domain.save();
    void queueSnapshotRebuild(domain.owner);
    if (previousOwner !== domain.owner) void queueSnapshotRebuild(previousOwner);
    void queueSnapshotRebuild('all');
    const summary = await summarizeRecentChecks(domain._id);
    return res.json({ domain: presentDomain(await populateDomainTenant(domain), summary) });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: 'Domain URL already exists' });
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
};

exports.deleteDomain = async (req, res, next) => {
  try {
    const domain = databaseEngine() === 'postgresql'
      ? await domainHealthRepository.findMonitor(req.params.id, { tenantId: req.scope?.tenantId || null, all: isSuperAdmin(req) })
      : await DomainMonitor.findOne({ _id: req.params.id, ...domainScopeQuery(req.scope) });
    if (!domain) return res.status(404).json({ error: 'Domain not found' });
    // Preserve historical evidence for monthly reports while removing active access.
    domain.enabled = false;
    domain.monitoringState = { ...(domain.monitoringState?.toObject?.() || domain.monitoringState || {}), archivedAt: new Date().toISOString() };
    domain.normalizedUrl = `archived:${domain._id}:${domain.normalizedUrl}`;
    if (databaseEngine() === 'postgresql') await domainHealthRepository.saveMonitor(domain);
    else await domain.save();
    void queueSnapshotRebuild(domain.owner);
    void queueSnapshotRebuild('all');
    return res.status(204).send();
  } catch (err) {
    return next(err);
  }
};

exports.checkDomainNow = async (req, res, next) => {
  try {
    const domain = databaseEngine() === 'postgresql'
      ? await domainHealthRepository.findMonitor(req.params.id, { tenantId: req.scope?.tenantId || null, all: isSuperAdmin(req) })
      : await DomainMonitor.findOne({ _id: req.params.id, ...domainScopeQuery(req.scope) });
    if (!domain) return res.status(404).json({ error: 'Domain not found' });

    const check = await runDomainCheck(domain);
    void queueSnapshotRebuild(domain.owner);
    void queueSnapshotRebuild('all');
    const summary = await summarizeRecentChecks(domain._id);
    return res.json({ domain: presentDomain(await populateDomainTenant(domain), summary), check });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
};

exports.deepScanDomain = async (req, res, next) => {
  try {
    const domain = databaseEngine() === 'postgresql'
      ? await domainHealthRepository.findMonitor(req.params.id, { tenantId: req.scope?.tenantId || null, all: isSuperAdmin(req) })
      : await DomainMonitor.findOne({ _id: req.params.id, ...domainScopeQuery(req.scope) });
    if (!domain) return res.status(404).json({ error: 'Domain not found' });

    const result = await storeDomainPageSpeedScan(domain, 'manual');
    void queueSnapshotRebuild(domain.owner);
    void queueSnapshotRebuild('all');
    return res.json({
      domain: presentDomain(await populateDomainTenant(domain), await summarizeRecentChecks(domain._id)),
      ...result
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
};

exports.getDomainPageSpeed = async (req, res, next) => {
  try {
    const domain = databaseEngine() === 'postgresql'
      ? await domainHealthRepository.findMonitor(req.params.id, { tenantId: req.scope?.tenantId || null, all: isSuperAdmin(req) })
      : await DomainMonitor.findOne({ _id: req.params.id, ...domainScopeQuery(req.scope) });
    if (!domain) return res.status(404).json({ error: 'Domain not found' });

    const pageSpeed = await getDomainPageSpeedOverview(domain._id);
    return res.json({
      domain: presentDomain(await populateDomainTenant(domain), await summarizeRecentChecks(domain._id)),
      ...pageSpeed
    });
  } catch (err) {
    return next(err);
  }
};

exports.getDomainChecks = async (req, res, next) => {
  try {
    const domain = databaseEngine() === 'postgresql'
      ? await domainHealthRepository.findMonitor(req.params.id, { tenantId: req.scope?.tenantId || null, all: isSuperAdmin(req) })
      : await DomainMonitor.findOne({ _id: req.params.id, ...domainScopeQuery(req.scope) });
    if (!domain) return res.status(404).json({ error: 'Domain not found' });

    const range = String(req.query.range || '24h');
    const hours = range === '7d' ? 24 * 7 : range === '30d' ? 24 * 30 : 24;
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    const checks = databaseEngine() === 'postgresql'
      ? (await domainHealthRepository.listChecks([String(domain._id)], since)).reverse()
      : await DomainHealthCheck.find({ domainId: domain._id, checkedAt: { $gte: since } })
      .sort({ checkedAt: 1 })
      .lean();

    const details = await getDomainStatusDetails(await populateDomainTenant(domain), checks);

    return res.json({
      domain: details.domain,
      overview: details.overview,
      checks: checks.map((check) => ({
        id: String(check._id),
        checkedAt: check.checkedAt,
        ok: check.ok,
        status: check.status || (check.ok ? 'ok' : 'error'),
        statusCode: check.statusCode,
        responseMs: check.responseMs,
        finalUrl: check.finalUrl,
        redirectCount: check.redirectCount,
        contentType: check.contentType,
        contentLength: check.contentLength,
        tlsValidTo: check.tlsValidTo,
        tlsDaysRemaining: check.tlsDaysRemaining,
        errorType: check.errorType,
        errorMessage: check.errorMessage,
        warningType: check.warningType,
        warningMessage: check.warningMessage
      }))
    });
  } catch (err) {
    return next(err);
  }
};

async function customerReport(req) {
  const owner = await ownerFromSlug(req.params.owner);
  if (!owner) throw Object.assign(new Error('Report not found'), { statusCode: 404 });
  const report = sanitizeCustomerReport(await buildPublicStatusReport({ owner: owner === 'All' ? 'all' : owner, scope: req.scope }));
  if (!report.domains.length) throw Object.assign(new Error('Report not found'), { statusCode: 404 });
  return report;
}
exports.getPublicStatusReport = async (req, res, next) => {
  try {
    const report = await customerReport(req);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(report);
  } catch (err) { if (err.statusCode) return res.status(err.statusCode).json({error:err.message}); return next(err); }
};
exports.downloadPublicStatusReportPdf = async (req, res, next) => {
  try {
    const report = await customerReport(req);
    const content = await generatePublicStatusPdf(report, requestLanguage(req));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="service-status-${report.ownerSlug}.pdf"`);
    return res.send(content);
  } catch (err) { if (err.statusCode) return res.status(err.statusCode).json({error:err.message}); return next(err); }
};
function monthlyTenant(req, res) {
  const id = String(req.params.tenantId || '');
  if (!/^[a-f\d]{24}$/i.test(id) || (req.scope?.tenantId ? String(req.scope.tenantId) !== id : req.role !== 'SuperAdmin')) {
    res.status(404).json({error:'Report not found'}); return null;
  }
  return id;
}
exports.listMonthlyReports = async (req,res,next) => {
  const tenant = monthlyTenant(req,res); if (!tenant) return;
  try {
    const { listMonthlyReports } = require('../services/domainMonthlyReportService');
    res.setHeader('Cache-Control','private, no-store');
    res.json(await listMonthlyReports(tenant));
  } catch(error) { next(error); }
};
exports.downloadMonthlyReport = async (req,res,next) => {
  const tenant = monthlyTenant(req,res); if (!tenant) return;
  try {
    const { ensureMonthlyReport, monthlyDownloadContent } = require('../services/domainMonthlyReportService');
    const report = await ensureMonthlyReport(tenant,req.params.month);
    if (!report) return res.status(404).json({error:'Report not found'});
    const content = await monthlyDownloadContent(report, requestLanguage(req));
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Content-Type','application/pdf');
    res.setHeader('Content-Disposition',`attachment; filename="service-report-${report.month}.pdf"`);
    res.send(content);
  } catch(error) { if(error.statusCode) return res.status(error.statusCode).json({error:error.message}); next(error); }
};
