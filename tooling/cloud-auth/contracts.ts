// Provider evidence stays on the server. Neither email nor provider roles are Loop grants.
export interface Identity {
  issuer: string;
  subject: string;
  organizationId: string;
  sessionId: string;
  expiresAt: number; // Unix milliseconds
}

export interface IdentityProvider {
  start(redirectUri: string): Promise<{ url: string; state: string; codeVerifier: string }>;
  exchange(code: string, codeVerifier: string): Promise<Identity>;
  active(identity: Identity): Promise<boolean>;
  revoke(identity: Identity): Promise<void>;
}

// Trusted, operator-issued binding. Replacing an invitation invalidates its sessions.
export interface Invitation {
  issuer: string;
  subject: string;
  organizationId: string;
  principal: string;
  tenant: string;
}

export interface SessionView {
  principal: string;
  tenant: string;
  expiresAt: number;
}
