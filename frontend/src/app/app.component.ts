import { UiLanguageService } from './i18n/ui-language.service';
import { UiTextPipe } from './i18n/ui-text.pipe';
import { CommonModule } from '@angular/common';
import { Component, effect, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { DateAdapter } from '@angular/material/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatDialog, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MfaApi } from './security/mfa-api.service';
import { MfaRecommendationComponent } from './security/mfa-recommendation.component';
import { MatMenuModule } from '@angular/material/menu';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { filter } from 'rxjs';
import { AuthService, FinanceTenant } from './services/auth.service';
import { AdminService, AdminTenant } from './services/admin.service';
import { ThemeService } from './services/theme.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    UiTextPipe,
    CommonModule,
    FormsModule,
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    MatButtonModule,
    MatIconModule,
    MatMenuModule,
    MatDialogModule,
    MatToolbarModule,
    MatTooltipModule
  ],
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss'
})
export class AppComponent {
  isPublicRoute = false;
  currentUrl = '';
  tenants: AdminTenant[] = [];
  tenantContextId = '';
  private tenantListLoaded = false;
  private recommendationUser?: string;
  private recommendation?: MatDialogRef<MfaRecommendationComponent, boolean>;

  constructor(
    public auth: AuthService,
    public theme: ThemeService,
    public ui: UiLanguageService,
    private admin: AdminService,
    private router: Router,
    private mfa: MfaApi,
    private dialog: MatDialog
  ) {
    const dateAdapter = inject(DateAdapter);
    effect(() => dateAdapter.setLocale(this.ui.locale()));
    this.currentUrl = this.router.url;
    this.isPublicRoute = this.isPublicPath(this.currentUrl);
    this.router.events
      .pipe(filter((event) => event instanceof NavigationEnd))
      .subscribe((event) => {
        this.currentUrl = (event as NavigationEnd).urlAfterRedirects;
        this.isPublicRoute = this.isPublicPath(this.currentUrl);
      });
    this.admin.tenantSaved$.subscribe((tenant) => {
      if (!this.auth.isSuperAdmin()) return;
      this.tenants = [...this.tenants.filter((item) => item.id !== tenant.id), tenant]
        .sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name));
    });
    this.admin.tenantDeleted$.subscribe((id) => {
      this.tenants = this.tenants.filter((tenant) => tenant.id !== id);
      if (this.auth.getTenantContextId() === id) {
        this.auth.setTenantContext(null);
        this.tenantContextId = '';
      }
    });
    this.auth.user$.subscribe((user) => {
      if (!user) {
        this.recommendationUser = undefined;
        this.recommendation?.close();
      } else if (user.role === 'User') {
        const id = user.id || user.userId;
        if (id && this.recommendationUser !== id) void this.recommendMfa(id);
      }
      if (user?.role === 'SuperAdmin' && !this.tenantListLoaded) this.loadTenantContexts();
      if (user?.role !== 'SuperAdmin') {
        this.tenants = user?.tenantOptions || [];
        this.tenantContextId = this.auth.getTenantContextId() || '';
        this.tenantListLoaded = false;
      }
    });
  }

  private async recommendMfa(id: string): Promise<void> {
    this.recommendationUser = id;
    try {
      const status = await this.mfa.status();
      if (this.recommendationUser !== id || !status.available || status.enabled || status.recommendationDismissed ||
          this.router.url.startsWith('/profile/security')) return;
      this.recommendation = this.dialog.open(MfaRecommendationComponent, { width: '460px' });
      this.recommendation.afterClosed().subscribe((openSettings) => {
        this.recommendation = undefined;
        if (openSettings) void this.router.navigate(['/profile/security']);
      });
    } catch {
      // A failed recommendation request does not interrupt access to the workspace.
    }
  }

  private loadTenantContexts(): void {
    this.tenantListLoaded = true;
    this.admin.listTenants().subscribe({
      next: (tenants) => {
        this.tenants = tenants;
        const selected = this.auth.restoreTenantContext(tenants);
        this.tenantContextId = selected?.id || '';
      },
      error: () => { this.tenantListLoaded = false; }
    });
  }

  tenantLabel(tenant: AdminTenant): string {
    return tenant.shortName || tenant.displayName || tenant.name;
  }

  changeTenantContext(tenantId: string): void {
    const tenant = this.tenants.find((item) => item.id === tenantId) || null;
    this.auth.setTenantContext(tenant);
    window.location.reload();
  }

  get financeTenantId(): string {
    return this.currentPath.match(/^\/project-tracker\/finance\/([^/]+)$/)?.[1] || '';
  }

  activeTenantLogo(financeTenants: FinanceTenant[] = []): string | null {
    if (this.auth.isFinanceWorkspace()) {
      return financeTenants.find(tenant => tenant.id === this.financeTenantId)?.logoDataUrl || null;
    }
    if (this.tenantContextId) {
      return this.tenants.find(tenant => tenant.id === this.tenantContextId)?.logoDataUrl || null;
    }
    return this.auth.getCurrentUser()?.tenantLogoDataUrl || null;
  }

  changeFinanceTenant(tenantId: string): void {
    void this.router.navigate(tenantId ? ['/project-tracker', 'finance', tenantId] : ['/home']);
  }

  get isWebhookSectionActive(): boolean {
    return this.currentPath.startsWith('/webhook');
  }

  get isWebhookTesterRoute(): boolean {
    return this.currentPath === '/webhook';
  }

  private isPublicPath(url: string): boolean {
    return url.startsWith('/status/');
  }

  private get currentPath(): string {
    return this.currentUrl.split(/[?#]/)[0] || '/';
  }

  preventCurrentWebhookClick(event: MouseEvent): void {
    if (!this.isWebhookTesterRoute) return;
    event.preventDefault();
    event.stopPropagation();
  }

  logout(): void {
    this.auth.logout();
  }
}
