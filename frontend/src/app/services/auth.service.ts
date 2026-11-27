import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { BehaviorSubject, Observable, of, startWith, switchMap } from 'rxjs';
import { catchError, distinctUntilChanged, finalize, map, shareReplay, tap } from 'rxjs/operators';
import { environment } from '../../environments/environment';
import { MsalService } from '@azure/msal-angular';
import type { MfaChallenge } from '../security/mfa-api.service';
import { loginRequest } from './msal.config';

export type TenantFeatureKey = 'mail' | 'domainHealth' | 'licenses' | 'workBoard' | 'effortTracking' | 'webhookTester';

export type TenantFeatureAccess = {
  enabled: boolean;
  edit: boolean;
  delete: boolean;
};

export type TenantFeatures = Record<TenantFeatureKey, TenantFeatureAccess>;

export type AuthUser = {
  id?: string;
  userId?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  role?: string;
  tenantId?: string | null;
  tenantName?: string | null;
  tenantDisplayName?: string | null;
  tenantLogoDataUrl?: string | null;
  tenantType?: string | null;
  tenantFeatures?: Partial<TenantFeatures>;
  tenantOptions?: TenantContext[];
};

export type FinanceTenant = { id: string; name: string; shortName?: string | null; logoDataUrl?: string | null };
type FinanceTenantList = { tenants: FinanceTenant[]; loading?: boolean; error?: boolean };

export type TenantContext = {
  id: string;
  name: string;
  displayName?: string;
  shortName?: string | null;
  type: 'company' | 'client' | 'finance';
  logoDataUrl?: string | null;
  features: TenantFeatures;
};

type SessionMeta = {
  sessionId?: string | null;
  accessExpiresAt?: string | null;
  refreshExpiresAt?: string | null;
  absoluteExpiresAt?: string | null;
  serverNow?: string | null;
};

export type AuthResponse = {
  user: AuthUser | null;
  session?: SessionMeta | null;
  verification?: MfaChallenge;
  recoveryCodes?: string[];
};

const FEATURE_ROUTES: Record<TenantFeatureKey, string> = {
  mail: '/mail',
  domainHealth: '/domain-health',
  licenses: '/licenses',
  effortTracking: '/effort-tracking',
  workBoard: '/project-tracker',
  webhookTester: '/webhook'
};

const FEATURE_ORDER: TenantFeatureKey[] = ['mail', 'domainHealth', 'licenses', 'workBoard', 'effortTracking', 'webhookTester'];

@Injectable({ providedIn: 'root' })
export class AuthService {
  private baseUrl = environment.apiBaseUrl;
  private currentUser: AuthUser | null = null;
  private refreshInFlight$: Observable<boolean> | null = null;
  private readonly redirectKey = 'epds-admin:returnUrl';
  private readonly tenantContextKeyPrefix = 'epds-admin:tenant-context:';

  private userSubject = new BehaviorSubject<AuthUser | null>(null);
  user$ = this.userSubject.asObservable().pipe(distinctUntilChanged());
  financeTenants$: Observable<FinanceTenantList> = this.user$.pipe(
    map((user) => user?.tenantType === 'finance' && user.role === 'Finance' ? (user.id || user.userId) : null),
    distinctUntilChanged(),
    switchMap((id) => id
      ? this.http.get<FinanceTenantList>(`${this.baseUrl}/finance/tenants`, { withCredentials: true }).pipe(
        startWith({ tenants: [], loading: true }),
        catchError(() => of({ tenants: [], error: true }))
      )
      : of({ tenants: [] })),
    shareReplay({ bufferSize: 1, refCount: true })
  );

  private isLoggedInSubject = new BehaviorSubject<boolean>(false);
  isLoggedIn$ = this.isLoggedInSubject.asObservable().pipe(distinctUntilChanged());

  private authReadySubject = new BehaviorSubject<boolean>(false);
  authReady$ = this.authReadySubject.asObservable().pipe(distinctUntilChanged());

  private tenantContextSubject = new BehaviorSubject<TenantContext | null>(null);
  tenantContext$ = this.tenantContextSubject.asObservable().pipe(distinctUntilChanged());

  constructor(
    private http: HttpClient,
    private router: Router,
    private msalService: MsalService
  ) {
    // The interceptor resolves AuthService too; wait until DI has finished
    // constructing this instance before sending the initial session request.
    queueMicrotask(() => this.checkSession().subscribe());
  }

  private applyUser(user: AuthUser | null): void {
    const previousUserId = this.currentUser?.id || this.currentUser?.userId || null;
    this.currentUser = user || null;
    const currentUserId = this.currentUser?.id || this.currentUser?.userId || null;
    if (!this.isSuperAdmin() || previousUserId !== currentUserId) {
      const options = user?.tenantOptions || [];
      const selected = options.length > 1
        ? options.find((tenant) => tenant.id === this.readStoredTenantContextId()) || options.find((tenant) => tenant.id === user?.tenantId) || options[0]
        : null;
      if (user && selected) {
        this.currentUser = {
          ...user, tenantId: selected.id, tenantName: selected.name, tenantDisplayName: selected.displayName,
          tenantLogoDataUrl: selected.logoDataUrl, tenantType: selected.type, tenantFeatures: selected.features
        };
      }
      this.tenantContextSubject.next(selected);
    }
    this.userSubject.next(this.currentUser);
    this.isLoggedInSubject.next(Boolean(this.currentUser));
    this.authReadySubject.next(true);
  }

  checkSession(): Observable<boolean> {
    return this.http.get<AuthResponse>(`${this.baseUrl}/auth/me`, {
      withCredentials: true,
      headers: { 'X-No-Redirect-On-401': '1' }
    }).pipe(
      tap((res) => this.applyUser(res?.user || null)),
      map((res) => Boolean(res?.user)),
      catchError(() => this.refreshSession())
    );
  }

  refreshSession(): Observable<boolean> {
    if (this.refreshInFlight$) return this.refreshInFlight$;
    this.refreshInFlight$ = this.http.post<AuthResponse>(`${this.baseUrl}/renew-token`, {}, {
      withCredentials: true,
      headers: { 'X-No-Redirect-On-401': '1' }
    }).pipe(
      tap((res) => this.applyUser(res?.user || null)),
      map((res) => Boolean(res?.user)),
      catchError(() => {
        this.applyUser(null);
        return of(false);
      }),
      finalize(() => {
        this.refreshInFlight$ = null;
      }),
      shareReplay(1)
    );
    return this.refreshInFlight$;
  }

  async loginWithMicrosoft(invitation?: { account: string; invite: string; email: string }): Promise<void> {
    const request = invitation ? { ...loginRequest, loginHint: invitation.email, prompt: 'select_account' } : loginRequest;
    const response = await this.msalService.loginPopup(request).toPromise();
    const microsoftToken = response?.idToken || response?.accessToken;
    if (!microsoftToken) throw new Error('Microsoft token was not returned');

    const authResponse = await this.http.post<AuthResponse>(
      `${this.baseUrl}/microsoft-login`,
      { accessToken: microsoftToken, account: invitation?.account, invite: invitation?.invite },
      { withCredentials: true, headers: { 'X-No-Redirect-On-401': '1' } }
    ).toPromise();

    this.applyUser(authResponse?.user || null);
    if (!authResponse?.user) throw new Error('Microsoft login did not return a user');
    this.navigatePostLogin();
  }

  loginWithPassword(email: string, password: string): Observable<AuthResponse> {
    return this.http.post<AuthResponse>(
      `${this.baseUrl}/login`,
      { email, password },
      { withCredentials: true, headers: { 'X-No-Redirect-On-401': '1' } }
    );
  }

  completePasswordLogin(response: AuthResponse): void {
    if (!response.user) return;
    this.applyUser(response.user);
    this.navigatePostLogin();
  }

  logout(): void {
    this.http.post(`${this.baseUrl}/logout`, {}, { withCredentials: true }).subscribe({
      next: () => this.finishLogout(),
      error: () => this.finishLogout()
    });
  }

  private finishLogout(): void {
    this.applyUser(null);
    if (!this.msalService.instance.getAllAccounts().length) {
      this.router.navigate(['/login']);
      return;
    }
    this.msalService.logoutPopup().subscribe({
      next: () => this.router.navigate(['/login']),
      error: () => this.router.navigate(['/login'])
    });
  }

  setRedirectUrl(url: string): void {
    try { sessionStorage.setItem(this.redirectKey, url); } catch {}
  }

  private getRedirectUrl(): string | null {
    try { return sessionStorage.getItem(this.redirectKey); } catch { return null; }
  }

  private clearRedirectUrl(): void {
    try { sessionStorage.removeItem(this.redirectKey); } catch {}
  }

  navigatePostLogin(): void {
    const requestedTarget = this.getRedirectUrl() || '/home';
    const target = (this.isFinanceTenant() && requestedTarget !== '/profile/security') || requestedTarget === '/home'
      ? this.defaultRouteAfterLogin()
      : requestedTarget;
    this.clearRedirectUrl();
    this.router.navigateByUrl(target);
  }

  getCurrentUser(): AuthUser | null {
    return this.currentUser;
  }

  getTenantContextId(): string | null {
    return this.tenantContextSubject.value?.id || (this.isSuperAdmin() ? this.readStoredTenantContextId() : null);
  }

  getTenantContext(): TenantContext | null {
    return this.tenantContextSubject.value;
  }

  setTenantContext(tenant: TenantContext | null): void {
    if (!this.isSuperAdmin() && !this.currentUser?.tenantOptions?.some((option) => option.id === tenant?.id)) return;
    if (this.isSuperAdmin()) this.tenantContextSubject.next(tenant);
    const userId = this.currentUser?.id || this.currentUser?.userId;
    if (!userId) return;
    try {
      const key = `${this.tenantContextKeyPrefix}${userId}`;
      if (tenant?.id) localStorage.setItem(key, tenant.id);
      else localStorage.removeItem(key);
    } catch {}
  }

  restoreTenantContext(tenants: TenantContext[]): TenantContext | null {
    if (!this.isSuperAdmin()) return null;
    const storedId = this.readStoredTenantContextId();
    const selected = tenants.find((tenant) => tenant.id === storedId) || null;
    this.tenantContextSubject.next(selected);
    return selected;
  }

  private readStoredTenantContextId(): string | null {
    const userId = this.currentUser?.id || this.currentUser?.userId;
    if (!userId) return null;
    try { return localStorage.getItem(`${this.tenantContextKeyPrefix}${userId}`); } catch { return null; }
  }

  isAuthenticated(): boolean {
    return Boolean(this.currentUser);
  }

  canAccessAdminFeatures(): boolean {
    return this.isSuperAdmin() || Boolean(this.currentUser?.tenantId || this.currentUser?.tenantName);
  }

  isFinanceTenant(): boolean {
    return this.currentUser?.tenantType === 'finance';
  }

  isFinanceWorkspace(): boolean {
    return this.isFinanceTenant() && this.currentUser?.role === 'Finance';
  }

  isWorkFieldTenant(): boolean {
    const type = this.isSuperAdmin() ? this.getTenantContext()?.type : this.currentUser?.tenantType;
    return type !== 'client' && type !== 'finance';
  }

  canManageWorkFields(): boolean {
    const role = this.currentUser?.role;
    const hasTenant = this.isSuperAdmin() ? Boolean(this.getTenantContext()) : Boolean(this.currentUser?.tenantId);
    return hasTenant && (role === 'Admin' || role === 'SuperAdmin') && this.isWorkFieldTenant() && this.canEditFeature('workBoard');
  }

  canAccessFeature(featureKey: TenantFeatureKey): boolean {
    if (this.isFinanceTenant()) return false;
    if (this.isSuperAdmin()) {
      const context = this.getTenantContext();
      return context ? Boolean(context.features?.[featureKey]?.enabled) : true;
    }
    return Boolean(this.currentUser?.tenantFeatures?.[featureKey]?.enabled);
  }

  enabledFeatureKeys(): TenantFeatureKey[] {
    return FEATURE_ORDER.filter((featureKey) => this.canAccessFeature(featureKey));
  }

  hasSingleFeatureAccess(): boolean {
    return !this.isSuperAdmin() && this.enabledFeatureKeys().length === 1;
  }

  singleFeatureRoute(): string | null {
    if (!this.hasSingleFeatureAccess()) return null;
    return FEATURE_ROUTES[this.enabledFeatureKeys()[0]];
  }

  defaultRouteAfterLogin(): string {
    return this.singleFeatureRoute() || '/home';
  }

  canEditFeature(featureKey: TenantFeatureKey): boolean {
    if (this.isFinanceTenant()) return false;
    if (this.isSuperAdmin()) {
      const context = this.getTenantContext();
      return context ? Boolean(context.features?.[featureKey]?.enabled && context.features?.[featureKey]?.edit) : true;
    }
    const feature = this.currentUser?.tenantFeatures?.[featureKey];
    return Boolean(feature?.enabled && feature?.edit);
  }

  canDeleteFeature(featureKey: TenantFeatureKey): boolean {
    if (this.isFinanceTenant()) return false;
    if (this.isSuperAdmin()) {
      const context = this.getTenantContext();
      return context ? Boolean(context.features?.[featureKey]?.enabled && context.features?.[featureKey]?.delete) : true;
    }
    const feature = this.currentUser?.tenantFeatures?.[featureKey];
    return Boolean(feature?.enabled && feature?.delete);
  }

  canManageUsers(): boolean {
    return this.isSuperAdmin() || (this.currentUser?.role === 'Admin' && Boolean(this.currentUser.tenantId) && !this.isFinanceTenant());
  }

  isSuperAdmin(): boolean {
    return this.currentUser?.role === 'SuperAdmin';
  }

  hasEpdsEmail(): boolean {
    const email = String(this.currentUser?.email || '').trim().toLowerCase();
    return email.endsWith('@epds.hu');
  }

  getFullName(): string {
    const user = this.currentUser;
    return `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || '';
  }

  getLastName(): string {
    return this.currentUser?.lastName || '';
  }
}
