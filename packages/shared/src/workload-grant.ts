import { z } from "zod";
import type { ToolConnection } from "./types/tool-access.js";

// Workload identity sign-in for remote MCP servers (OAuth Workload Authorization Grant).

export const createWorkloadGrantConnectionSchema = z.object({
  link: z.string().trim().url("Enter the server's full address, starting with https://").max(4096),
  name: z.string().trim().min(1).max(160).optional(),
  /** The authorization server's issuer address. Omitted means "find it from the server". */
  authorizationServer: z.string().trim().url("Enter the authorization server's full address, starting with https://").max(4096).optional(),
  applicationId: z.string().uuid().optional(),
}).strict();
export type CreateWorkloadGrantConnection = z.infer<typeof createWorkloadGrantConnectionSchema>;

export interface WorkloadGrantStatus {
  connectionId: string;
  /** The Paperclip issuer the authorization server must trust for this company. */
  issuer: string;
  jwksUri: string;
  discoveryUrl: string;
  /** True when the instance's public address changed after setup, so the trusted issuer no longer matches. */
  issuerChanged: boolean;
  /** Whether the authorization server's metadata lists the grant. Some list it only after the issuer is registered. */
  grantAdvertised: boolean;
  authorizationServerIssuer: string;
  tokenEndpoint: string;
  resource: string;
  /** Subjects the grants carry: one per agent, plus the connection itself for setup and health checks. */
  agentSubjectPrefix: string;
  connectionSubject: string;
}

export interface WorkloadGrantSetupResult {
  connectionId: string;
  connection: ToolConnection;
  workloadGrant: WorkloadGrantStatus;
}
