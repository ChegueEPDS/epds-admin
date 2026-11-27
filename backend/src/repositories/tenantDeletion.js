const mongoose = require('mongoose');
const Tenant = require('../models/tenant');
const User = require('../models/user');
const ClientCompany = require('../models/clientCompany');
const DomainMonitor = require('../models/domainMonitor');
const DomainSnapshot = require('../models/domainStatusReportSnapshot');
const EffortProject = require('../models/effortProject');
const EffortTask = require('../models/effortTask');
const License = require('../models/licenseCustomer');
const LicenseEvent = require('../models/licenseEvent');
const { WorkItem } = require('../models/workItem');
const { WorkDocument } = require('../models/workDocument');
require('../services/mfaStore');

async function inspectOrDelete(id, confirm) {
  return mongoose.connection.transaction(async (session) => {
    const target = await Tenant.findById(id).select('name displayName').session(session).lean();
    if (!target) return null;
    const tenantId = target._id;
    const match = { tenantId };
    const member = { $or: [match, { additionalTenantIds: tenantId }] };
    const members = await User.find(member).select('role tenantId additionalTenantIds').session(session).lean();
    const exclusive = [];
    const shared = [];
    for (const user of members) {
      const others = [user.tenantId, ...(user.additionalTenantIds || [])]
        .filter((value) => value && String(value) !== id);
      if (!others.length && user.role !== 'SuperAdmin') exclusive.push(user._id);
      else shared.push({ id: user._id, primary: others[0] || null, additional: others.slice(1) });
    }
    const userId = { $in: exclusive };
    const clientMember = { tenantIds: tenantId };
    const exclusiveClient = { ...clientMember, 'tenantIds.1': { $exists: false } };
    const ids = async (model, filter) => (await model.find(filter).select('_id').session(session).lean()).map(({ _id }) => _id);
    const domains = await DomainMonitor.find(match).select('owner').session(session).lean();
    const domainId = { $in: domains.map(({ _id }) => _id) };
    const reportSlugs = await DomainSnapshot.distinct('ownerSlug', { 'report.domains.domain.tenantId': id }).session(session);
    const ownerSlugs = domains.map(({ owner }) => String(owner || 'EPDS').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''));
    if (domains.length) ownerSlugs.push('all');
    const reports = { ownerSlug: { $in: [...new Set([...reportSlugs, ...ownerSlugs])] } };
    const dashboards = mongoose.connection.db.collection('work_dashboard_snapshots');
    const licenseId = { $in: await ids(License, match) };
    const eventId = { $in: await ids(LicenseEvent, { licenseId }) };
    const effortTasks = { $or: [match, { projectId: { $in: await ids(EffortProject, match) } }] };
    const records = [
      ['sessions', require('../models/session'), { $or: [match, { userId }] }],
      ['mfa', mongoose.model('LocalMfa'), { _id: userId }],
      ['effortTasks', EffortTask, effortTasks],
      ['effortProjects', EffortProject, match],
      ['notifications', require('../models/weeklyWorkSummary'), { 'payload.tenantId': id }],
      ['documents', WorkDocument, match, 'storageKey'],
      ['subWorks', require('../models/subWorkItem'), match],
      ['works', WorkItem, match, 'customFields'],
      ['sequences', require('../models/workSequence'), match],
      ['domainOperations', require('../models/domainOperation'), { tenantId: id }],
      ['domainChecks', require('../models/domainHealthCheck'), { domainId }],
      ['domainRollups', require('../models/domainHealthDailyRollup'), { domainId }],
      ['pageSpeedScans', require('../models/domainPageSpeedScan'), { domainId }],
      ['domainPdfs', require('../models/domainStatusPdf'), reports],
      ['domainReports', DomainSnapshot, reports],
      ['domains', DomainMonitor, match],
      ['webhookDeliveries', require('../models/webhookDelivery'), { eventId }],
      ['licenseEvents', LicenseEvent, { licenseId }],
      ['licenses', License, match, 'licenseFile mobileAppFile'],
      ['clients', ClientCompany, exclusiveClient],
      ['users', User, { _id: userId }]
    ];
    const counts = {};
    for (const [key, model, filter] of records) {
      counts[key] = await model.countDocuments(filter).session(session);
    }
    counts.dashboards = await dashboards.countDocuments({ _id: id }, { session });
    counts.userMemberships = shared.length;
    counts.clientMemberships = await ClientCompany.countDocuments(clientMember).session(session) - counts.clients;
    const timeEntries = await EffortTask.aggregate([
      { $match: { $or: [...effortTasks.$or, { 'sessions.userId': userId }] } },
      { $unwind: '$sessions' },
      { $match: { $or: [...effortTasks.$or, { 'sessions.userId': userId }] } },
      { $count: 'count' }
    ]).session(session);
    counts.effortSessions = timeEntries[0]?.count || 0;
    const impact = { tenant: { id, name: target.name, displayName: target.displayName }, counts };
    if (!confirm?.(impact)) return { impact };

    const files = [];
    for (const [, model, filter, projection] of records) {
      if (projection) {
        const references = model === WorkItem
          ? await model.collection.find(filter, { session, projection: { customFields: 1 } }).toArray()
          : await model.find(filter).select(projection).session(session).lean();
        files.push(...references);
      }
      await model.deleteMany(filter, { session });
    }
    await EffortTask.updateMany({ 'sessions.userId': userId }, { $pull: { sessions: { userId } } }, { session });
    await EffortTask.updateMany({ 'activeTimer.userId': userId }, { $unset: { activeTimer: 1 } }, { session });
    await ClientCompany.updateMany(clientMember, { $pull: { tenantIds: tenantId } }, { session });
    for (const user of shared) {
      await User.updateOne({ _id: user.id }, {
        $set: { tenantId: user.primary, additionalTenantIds: user.additional }
      }, { session });
    }
    await Tenant.updateMany({ ownerUserId: userId }, { $unset: { ownerUserId: 1 } }, { session });
    await dashboards.deleteOne({ _id: id }, { session });
    await Tenant.deleteOne({ _id: tenantId }, { session });
    return { impact, files };
  }, { readConcern: { level: 'snapshot' } });
}

module.exports = { inspectOrDelete };
