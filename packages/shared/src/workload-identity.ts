export const WORKLOAD_IDENTITY_KEY_ALGORITHM = "ES256";

export interface WorkloadIdentityKeySummary {
  keyId: string;
  algorithm: typeof WORKLOAD_IDENTITY_KEY_ALGORITHM;
  status: "active" | "retiring";
  createdAt: string;
}

/** Board view of a company's Workload Identity Provider issuer and its published signing keys. */
export interface WorkloadIdentityDescriptor {
  enabled: boolean;
  issuer: string | null;
  jwksUri: string | null;
  metadataUrl: string | null;
  keys: WorkloadIdentityKeySummary[];
}
