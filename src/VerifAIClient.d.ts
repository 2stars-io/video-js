// VerifAI Web SDK type definitions.

export type TrustLevel = 'BASELINE' | 'MEDIUM' | 'HIGH' | 'VERY_HIGH';
export type VerifyStatus = 'TRUSTED' | 'NEW_DEVICE' | 'PENDING' | 'REJECTED' | 'FEATURE_DISABLED' | 'ERROR';
export type DeviceType = 'web' | 'android' | 'ios' | 'pc';

export interface VerifAIClientOptions {
  /** Your `hbs_live_…` API key (or `hbs_test_…` for sandbox). */
  apiKey: string;
  /** Override the API base URL (e.g. for staging or self-hosted). */
  baseUrl?: string;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
}

export interface RegistrationResult {
  success: boolean;
  deviceId?: string;
  masterHash?: string;
  error?: string;
}

export interface VerificationResult {
  status: VerifyStatus;
  /** Set on NEW_DEVICE — the customer should poll or display approval UI. */
  sessionId?: string | null;
  deviceId?: string;
  trustLevel: TrustLevel;
  trustScore: number;
  loginCount?: number;
  /** Reason for non-TRUSTED outcome: `new_device` | `hard_mismatch` | `integrity_regression` | `signal_drift`. */
  reason?: string;
  /** Soft signals that drifted since last verify (only set on TRUSTED with drift, or hard_mismatch). */
  drift?: string[];
  error?: string;
}

export interface TrustScore {
  level: TrustLevel;
  score: number;
  loginCount: number;
  ageInDays: number;
  error?: string;
}

export interface Device {
  id: string;
  type: DeviceType;
  deviceId: string;
  name: string;
  brand?: string;
  model?: string;
  loginCount: number;
  firstSeen: string;
  lastSeen: string;
  lastCountry?: string;
}

export class VerifAIClient {
  constructor(options: VerifAIClientOptions);

  /** First login — captures and uploads the device profile. */
  register(userId: string): Promise<RegistrationResult>;

  /** Subsequent logins — returns the trust verdict. */
  verify(userId: string): Promise<VerificationResult>;

  /** Trust score / login count / age in days for the current device. */
  getTrustScore(userId: string): Promise<TrustScore>;

  /** All trusted devices for this user, across all platforms. */
  listDevices(userId: string): Promise<Device[]>;

  /** Remove a trusted device. */
  removeDevice(deviceId: string, type?: DeviceType): Promise<boolean>;

  /** Approve a pending session (for the cross-device approval flow). */
  approveDevice(sessionId: string): Promise<boolean>;
  rejectDevice(sessionId: string, reason?: string): Promise<boolean>;
}

export default VerifAIClient;
