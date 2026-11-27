const { withTransaction } = require('../../postgres');

const tenant = 'tenant_id=$1';
const member = '(tenant_id=$1 OR $1=ANY(additional_tenant_ids))';
const exclusiveUser = `${member} AND role<>'SuperAdmin'
  AND (tenant_id IS NULL OR tenant_id=$1)
  AND cardinality(array_remove(additional_tenant_ids,$1))=0`;
const deletedUsers = `SELECT id FROM users WHERE ${exclusiveUser}`;
const deletedClients = `SELECT client_company_id FROM client_company_tenants WHERE tenant_id=$1
  EXCEPT SELECT client_company_id FROM client_company_tenants WHERE tenant_id<>$1`;
const domains = 'SELECT id FROM domain_monitors WHERE tenant_id=$1';
const licenses = 'SELECT id FROM license_customers WHERE tenant_id=$1';
const events = `SELECT id FROM license_events WHERE license_id IN (${licenses})`;
const projects = 'SELECT id FROM effort_projects WHERE tenant_id=$1';
const tasks = `SELECT id FROM effort_tasks WHERE tenant_id=$1 OR project_id IN (${projects})`;

const reportMatch = `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(report->'domains')='array'
    THEN report->'domains' ELSE '[]'::jsonb END) AS entry WHERE entry->'domain'->>'tenantId'=$1)`;
const reportOwners = `SELECT owner_slug FROM domain_status_report_snapshots WHERE ${reportMatch}
  UNION SELECT trim(both '-' FROM regexp_replace(lower(owner), '[^a-z0-9]+', '-', 'g'))
    FROM domain_monitors WHERE tenant_id=$1
  UNION SELECT 'all' WHERE EXISTS (SELECT 1 FROM domain_monitors WHERE tenant_id=$1)`;

// Count and delete with the same predicates. Keep parent rows available until their dependants are removed.
const records = [
  ['sessions', 'sessions', `${tenant} OR user_id IN (${deletedUsers})`],
  ['mfa', 'local_mfa', `user_id IN (${deletedUsers})`],
  ['effortSessions', 'effort_sessions', `task_id IN (${tasks}) OR user_id IN (${deletedUsers})`],
  ['effortTasks', 'effort_tasks', `id IN (${tasks})`],
  ['effortProjects', 'effort_projects', tenant],
  ['notifications', 'accounting_notification_outbox', "payload->>'tenantId'=$1"],
  ['statusChanges', 'work_status_changes', tenant],
  ['documents', 'work_documents', tenant, 'storage_key AS "storageKey"'],
  ['subWorks', 'sub_work_items', tenant],
  ['works', 'work_items', tenant, 'custom_fields AS "customFields"'],
  ['sequences', 'work_sequences', tenant],
  ['dashboards', 'work_dashboard_snapshots', tenant],
  ['domainOperations', 'domain_operations', tenant],
  ['domainChecks', 'domain_health_checks', `domain_id IN (${domains})`],
  ['domainRollups', 'domain_health_daily_rollups', `domain_id IN (${domains})`],
  ['pageSpeedScans', 'domain_page_speed_scans', `domain_id IN (${domains})`],
  ['domainPdfs', 'domain_status_pdfs', `owner_slug IN (${reportOwners})`],
  ['domainReports', 'domain_status_report_snapshots', `owner_slug IN (${reportOwners})`],
  ['domains', 'domain_monitors', tenant],
  ['webhookDeliveries', 'webhook_deliveries', `event_id IN (${events})`],
  ['licenseEvents', 'license_events', `license_id IN (${licenses})`],
  ['licenses', 'license_customers', tenant, 'details'],
  ['clients', 'client_companies', `id IN (${deletedClients})`],
  ['clientMemberships', 'client_company_tenants', `${tenant} AND client_company_id NOT IN (${deletedClients})`],
  ['users', 'users', exclusiveUser],
  ['userMemberships', 'users', member, null, `UPDATE users SET
    tenant_id=CASE WHEN tenant_id=$1 THEN (array_remove(additional_tenant_ids,$1))[1] ELSE tenant_id END,
    additional_tenant_ids=array_remove(array_remove(additional_tenant_ids,$1),
      CASE WHEN tenant_id=$1 THEN (array_remove(additional_tenant_ids,$1))[1] ELSE NULL END),
    updated_at=now() WHERE ${member}`]
];

async function inspectOrDelete(id, confirm) {
  return withTransaction(async (client) => {
    if (confirm) {
      // Prevent changes to the impact between confirmation and commit, including tables without tenant FKs.
      const tables = [...new Set(['tenants', ...records.map(([, table]) => table)])].sort();
      await client.query(`LOCK TABLE ${tables.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
    }
    const { rows: [target] } = await client.query('SELECT id, name, display_name AS "displayName" FROM tenants WHERE id=$1', [id]);
    if (!target) return null;

    const counts = {};
    for (const [key, table, filter] of records) {
      const { rows: [row] } = await client.query(`SELECT count(*)::int AS count FROM ${table} WHERE ${filter}`, [id]);
      counts[key] = row.count;
    }
    counts.userMemberships -= counts.users;
    const impact = { tenant: target, counts };
    if (!confirm?.(impact)) return { impact };

    const files = [];
    for (const [, table, filter, returning, update] of records) {
      const sql = update || `DELETE FROM ${table} WHERE ${filter}${returning ? ` RETURNING ${returning}` : ''}`;
      const { rows } = await client.query(sql, [id]);
      if (returning) files.push(...rows);
    }
    await client.query('DELETE FROM tenants WHERE id=$1', [id]);
    return { impact, files };
  }, confirm ? {} : { isolationLevel: 'REPEATABLE READ' });
}

module.exports = { inspectOrDelete };
