/** Records and the storage contract for accounts, devices, refresh tokens and sign-in flows. */

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string | null;
  googleSub: string | null;
  fullName: string | null;
  avatarUrl: string | null;
  emailVerified: boolean;
  tier: string;
  createdAt: Date;
}

export interface DeviceRecord {
  id: string;
  userId: string;
  clientDeviceId: string;
  name: string | null;
  platform: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
}

export interface RefreshRecord {
  tokenHash: string;
  familyId: string;
  userId: string;
  deviceId: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface AuthFlow {
  state: string;
  appChallenge: string;
  googleVerifier: string;
  nonce: string;
  clientDeviceId: string;
  deviceName: string | null;
  platform: string | null;
  expiresAt: Date;
  userId: string | null;
  exchangeHash: string | null;
  consumedAt: Date | null;
}

export type RotateOutcome =
  | { kind: "rotated"; userId: string; deviceId: string; familyId: string }
  | { kind: "reuse"; userId: string; familyId: string }
  | { kind: "invalid" };

export interface NewUser {
  email: string;
  passwordHash: string | null;
  googleSub: string | null;
  fullName: string | null;
  avatarUrl: string | null;
  emailVerified: boolean;
}

export class EmailTakenError extends Error {
  constructor() {
    super("email already registered");
  }
}

export interface AuthStore {
  createUser(user: NewUser): Promise<UserRecord>;
  findUserById(id: string): Promise<UserRecord | null>;
  /** Billing hook (Stripe webhooks, admin, tests). Returns false when the user does not exist. */
  setUserTier(userId: string, tier: string): Promise<boolean>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserByGoogleSub(sub: string): Promise<UserRecord | null>;
  /** Attaches a Google identity; clears the password when the old email was never verified. */
  linkGoogle(userId: string, sub: string, profile: { fullName: string | null; avatarUrl: string | null }): Promise<UserRecord>;

  upsertDevice(userId: string, clientDeviceId: string, meta: { name: string | null; platform: string | null }): Promise<DeviceRecord>;
  listDevices(userId: string): Promise<DeviceRecord[]>;
  /** Marks the device revoked and revokes its refresh tokens. False when it is not the user's device. */
  revokeDevice(userId: string, deviceId: string): Promise<boolean>;
  isDeviceActive(userId: string, deviceId: string): Promise<boolean>;

  insertRefresh(record: RefreshRecord): Promise<void>;
  /** Atomically consumes `oldHash` and inserts `next`. A second use of a consumed token revokes the family. */
  rotateRefresh(oldHash: string, next: Pick<RefreshRecord, "tokenHash" | "expiresAt" | "createdAt">, now: Date): Promise<RotateOutcome>;
  revokeFamilyByHash(tokenHash: string): Promise<void>;

  saveFlow(flow: AuthFlow): Promise<void>;
  getFlow(state: string, now: Date): Promise<AuthFlow | null>;
  /** True only for the first completion of a pending flow (callback replay returns false). */
  completeFlow(state: string, userId: string, exchangeHash: string): Promise<boolean>;
  /** Single use; returns the flow only for the first caller. */
  consumeExchange(exchangeHash: string, now: Date): Promise<AuthFlow | null>;

  /** Removes the user and everything that cascades from it. */
  deleteUser(userId: string): Promise<void>;
}
