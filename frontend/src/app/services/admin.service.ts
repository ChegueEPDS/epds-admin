import type { UiLanguage } from '../i18n/ui-language.service';
import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Observable, Subject, map, tap } from 'rxjs';
import { environment } from '../../environments/environment';
import type { TenantFeatures } from './auth.service';

export type AccountingNotifications = {
  mode: 'off' | 'single' | 'entity';
  language: UiLanguage;
  email?: string;
  entityEmails?: Record<string, string>;
};

export interface TenantDeletionImpact {
  tenant: Pick<AdminTenant, 'id' | 'name' | 'displayName'>;
  counts: Record<string, number>;
  confirmation: string;
}

export type AdminTenant = {
  id: string;
  name: string;
  displayName?: string;
  shortName?: string | null;
  logoDataUrl?: string | null;
  type: TenantType;
  defaultCurrency?: string;
  workTurnoverDay?: string;
  alignWorkSequence?: boolean;
  financeAccess?: boolean;
  weeklyWorkSummary?: boolean;
  accountingNotifications?: AccountingNotifications | null;
  features: TenantFeatures;
  accountingEntities?: { id: string; label: string }[];
  ownerUserId?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export type TenantType = 'company' | 'client' | 'finance';

export type TenantPayload = {
  logoDataUrl?: string | null;
  name: string;
  displayName?: string;
  shortName?: string | null;
  type: TenantType;
  defaultCurrency?: string;
  workTurnoverDay?: string;
  alignWorkSequence?: boolean;
  features: TenantFeatures;
  financeAccess?: boolean;
  weeklyWorkSummary?: boolean;
  accountingNotifications?: AccountingNotifications | null;
};

export type LoginMethod = 'microsoft' | 'password';

export type AdminUser = {
  loginMethod: LoginMethod;
  pendingActivation: boolean;
  invitationExpiresAt?: string | null;
  invitationSent?: boolean;
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  tenantId?: string | null;
  tenantIds?: string[];
  canManage?: boolean;
  tenantName?: string | null;
  tenantDisplayName?: string | null;
  azureId?: string | null;
  lastLoginAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export type AssignableRole = 'User' | 'Admin' | 'Finance';

export type CreateAdminUserPayload = {
  language?: UiLanguage;
  email: string;
  loginMethod: LoginMethod;
  firstName: string;
  lastName: string;
  tenantId: string;
  tenantIds?: string[];
  role: AssignableRole;
};

export type UpdateAdminUserPayload = {
  email: string;
  firstName: string;
  lastName: string;
  tenantId: string;
  tenantIds?: string[];
  role: AssignableRole;
};

export type IntegrationClient = {
  id: string;
  name: string;
  keyPrefix: string;
  status: 'active' | 'revoked';
  scopes: string[];
  webhookUrl: string;
  webhookEnabled: boolean;
  lastUsedAt: string | null;
  lastWebhookSuccessAt: string | null;
  revokedAt: string | null;
  deliveryCounts: { pending: number; delivered: number; dead: number };
  lastDeliveryError: string;
  lastDeliveryErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type IntegrationPayload = {
  name: string;
  webhookUrl: string;
  webhookEnabled: boolean;
};

export type IntegrationCredentials = {
  apiKey?: string;
  webhookSecret?: string;
};

export type IntegrationMutationResult = {
  client: IntegrationClient;
  credentials?: IntegrationCredentials;
};

@Injectable({ providedIn: 'root' })
export class AdminService {
  private readonly tenantSaved = new Subject<AdminTenant>();
  readonly tenantSaved$ = this.tenantSaved.asObservable();
  private readonly tenantDeleted = new Subject<string>();
  readonly tenantDeleted$ = this.tenantDeleted.asObservable();

  private baseUrl = `${environment.apiBaseUrl}/admin`;

  constructor(private http: HttpClient) {}

  listUsers(): Observable<AdminUser[]> {
    return this.http.get<{ users: AdminUser[] }>(`${this.baseUrl}/users`, { withCredentials: true })
      .pipe(map((res) => res.users || []));
  }

  createUser(payload: CreateAdminUserPayload): Observable<AdminUser> {
    return this.http.post<{ user: AdminUser }>(`${this.baseUrl}/users`, payload, { withCredentials: true })
      .pipe(map((res) => res.user));
  }

  userTenantOptions(): Observable<AdminTenant[]> {
    return this.http.get<{ tenants: AdminTenant[] }>(`${this.baseUrl}/users/tenant-options`)
      .pipe(map((res) => res.tenants));
  }

  resendInvitation(userId: string): Observable<AdminUser> {
    return this.http.post<{ user: AdminUser }>(
      `${this.baseUrl}/users/${encodeURIComponent(userId)}/invitation`, {}
    ).pipe(map((res) => res.user));
  }

  sendRecoveryLink(userId: string): Observable<{ ok: boolean }> {
    return this.http.post<{ ok: boolean }>(`${this.baseUrl}/users/${encodeURIComponent(userId)}/recovery`, {});
  }

  updateUserRole(userId: string, role: AssignableRole): Observable<AdminUser> {
    return this.http.patch<{ user: AdminUser }>(
      `${this.baseUrl}/users/${encodeURIComponent(userId)}/role`,
      { role },
      { withCredentials: true }
    ).pipe(map((res) => res.user));
  }

  updateUser(userId: string, payload: UpdateAdminUserPayload): Observable<AdminUser> {
    return this.http.patch<{ user: AdminUser }>(
      `${this.baseUrl}/users/${encodeURIComponent(userId)}`,
      payload,
      { withCredentials: true }
    ).pipe(map((res) => res.user));
  }

  listTenants(): Observable<AdminTenant[]> {
    return this.http.get<{ tenants: AdminTenant[] }>(`${this.baseUrl}/tenants`, { withCredentials: true })
      .pipe(map((res) => res.tenants || []));
  }

  tenantDeletionImpact(tenantId: string): Observable<TenantDeletionImpact> {
    return this.http.get<TenantDeletionImpact>(
      `${this.baseUrl}/tenants/${encodeURIComponent(tenantId)}/deletion-impact`,
      { withCredentials: true }
    );
  }

  deleteTenant(tenantId: string, confirmation: string): Observable<{ failedFiles: number }> {
    return this.http.delete<{ failedFiles: number }>(
      `${this.baseUrl}/tenants/${encodeURIComponent(tenantId)}`,
      { body: { confirmation }, withCredentials: true }
    ).pipe(tap(() => this.tenantDeleted.next(tenantId)));
  }

  tenantCurrencies(): Observable<string[]> {
    return this.http.get<{ currencies: string[] }>(`${this.baseUrl}/tenant-currencies`, { withCredentials: true })
      .pipe(map((res) => res.currencies));
  }

  createTenant(payload: TenantPayload): Observable<AdminTenant> {
    return this.http.post<{ tenant: AdminTenant }>(`${this.baseUrl}/tenants`, payload, { withCredentials: true })
      .pipe(map((res) => res.tenant), tap((tenant) => this.tenantSaved.next(tenant)));
  }

  updateTenant(tenantId: string, payload: TenantPayload): Observable<AdminTenant> {
    return this.http.patch<{ tenant: AdminTenant }>(
      `${this.baseUrl}/tenants/${encodeURIComponent(tenantId)}`,
      payload,
      { withCredentials: true }
    ).pipe(map((res) => res.tenant), tap((tenant) => this.tenantSaved.next(tenant)));
  }

  listIntegrations(): Observable<IntegrationClient[]> {
    return this.http.get<{ clients: IntegrationClient[] }>(`${this.baseUrl}/integrations`, { withCredentials: true })
      .pipe(map((res) => res.clients || []));
  }

  createIntegration(payload: IntegrationPayload): Observable<IntegrationMutationResult> {
    return this.http.post<IntegrationMutationResult>(`${this.baseUrl}/integrations`, payload, { withCredentials: true });
  }

  updateIntegration(id: string, payload: IntegrationPayload): Observable<IntegrationMutationResult> {
    return this.http.patch<IntegrationMutationResult>(
      `${this.baseUrl}/integrations/${encodeURIComponent(id)}`,
      payload,
      { withCredentials: true }
    );
  }

  rotateIntegrationApiKey(id: string): Observable<IntegrationMutationResult> {
    return this.http.post<IntegrationMutationResult>(
      `${this.baseUrl}/integrations/${encodeURIComponent(id)}/rotate-api-key`, {}, { withCredentials: true }
    );
  }

  rotateIntegrationWebhookSecret(id: string): Observable<IntegrationMutationResult> {
    return this.http.post<IntegrationMutationResult>(
      `${this.baseUrl}/integrations/${encodeURIComponent(id)}/rotate-webhook-secret`, {}, { withCredentials: true }
    );
  }

  revokeIntegration(id: string): Observable<IntegrationMutationResult> {
    return this.http.post<IntegrationMutationResult>(
      `${this.baseUrl}/integrations/${encodeURIComponent(id)}/revoke`, {}, { withCredentials: true }
    );
  }

  retryIntegrationDeliveries(id: string): Observable<number> {
    return this.http.post<{ retried: number }>(
      `${this.baseUrl}/integrations/${encodeURIComponent(id)}/retry-deliveries`, {}, { withCredentials: true }
    ).pipe(map((res) => res.retried || 0));
  }
}
