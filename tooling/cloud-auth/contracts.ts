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

export type Role = 'owner' | 'editor' | 'viewer';
export interface PairSelection { userCode: string; orgId: string; projectId: string; version: number }
export interface PairApproval extends PairSelection { repo: string; revision: string }
export interface DeskView extends SessionView {
  pairing?: { orgId: string; projectId: string };
  context: string; // Per-session write precondition, not a session handle.
  organizations: {
    id: string;
    name: string;
    version: number;
    role: Role;
    projects: { id: string; name: string }[];
    members: { principal: string; role: Role }[]; // Owners only.
  }[];
}

type Target = { orgId: string; version: number };
export type DeskCommand =
  | { action: 'organization'; name: string }
  | (Target & { action: 'project'; name: string })
  | (Target & { action: 'invite'; principal: string })
  | (Target & { action: 'remove'; principal: string })
  | (Target & { action: 'role'; principal: string; role: 'viewer' | 'editor' });
