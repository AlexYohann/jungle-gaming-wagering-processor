import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

/**
 * Authentication is deliberately NOT implemented (ARCHITECTURE.md, "Autenticação"). These are the
 * extension points the real implementation would fill:
 * - ProviderAuthGuard: would validate a JWT (OAuth2 client credentials issued per provider by
 *   Keycloak/Zitadel, verified against the IdP JWKS) and attach the authenticated provider id;
 * - ProviderIdentityPort: would require that the authenticated provider equals `providerId` in the body.
 * Health and metrics are marked @Public() and stay open.
 */

export const IS_PUBLIC = 'isPublic';
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, [context.getHandler(), context.getClass()]);
    if (isPublic === true) {
      return true;
    }
    // No-op: every caller is accepted until an IdP is integrated.
    return true;
  }
}

export interface ProviderIdentityPort {
  /** Throws when the authenticated caller may not act as `providerId`. */
  assertMayActAs(providerId: string): void;
}

/** Current implementation: trusts the providerId in the payload (no authentication yet). */
export class TrustPayloadProviderIdentity implements ProviderIdentityPort {
  // Intentionally accepts any providerId: there is no authenticated identity to compare with yet.
  assertMayActAs(): void {
    return;
  }
}
