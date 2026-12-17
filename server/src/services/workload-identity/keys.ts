import { createHash, generateKeyPairSync } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { companies, workloadIdentityKeys, type Db } from "@paperclipai/db";
import {
  WORKLOAD_IDENTITY_KEY_ALGORITHM,
  type WorkloadIdentityDescriptor,
  type WorkloadIdentityKeySummary,
} from "@paperclipai/shared";
import { notFound } from "../../errors.js";
import { localEncryptedProvider } from "../../secrets/local-encrypted-provider.js";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";

const PUBLISHED_STATUSES: Array<"active" | "retiring"> = ["active", "retiring"];

type EcPublicJwk = { kty: string; crv: string; x: string; y: string };

export type WorkloadIdentityRotationActor = {
  actorType: "user" | "agent";
  actorId: string;
  agentId: string | null;
  runId: string | null;
};

export function parseWorkloadIdentityIssuerOrigin(value: string | undefined): string | null {
  const configured = value?.trim();
  if (!configured) return null;
  const url = new URL(configured);
  const isBareOrigin = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  if (url.protocol !== "https:" || !isBareOrigin) {
    throw new Error("PAPERCLIP_WIP_ISSUER_ORIGIN must be an https origin without a path, query or credentials");
  }
  return url.origin;
}

export function workloadIdentityLocations(issuerOrigin: string, companyId: string) {
  const issuerPath = `/wip/c/${companyId}`;
  return {
    issuer: issuerOrigin + issuerPath,
    jwksUri: `${issuerOrigin}${issuerPath}/jwks.json`,
    metadataUrl: `${issuerOrigin}/.well-known/oauth-authorization-server${issuerPath}`,
  };
}

function jwkThumbprint(jwk: EcPublicJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash("sha256").update(canonical).digest("base64url");
}

function toSummary(row: typeof workloadIdentityKeys.$inferSelect): WorkloadIdentityKeySummary {
  return {
    keyId: row.keyId,
    algorithm: WORKLOAD_IDENTITY_KEY_ALGORITHM,
    status: row.status === "active" ? "active" : "retiring",
    createdAt: row.createdAt.toISOString(),
  };
}

function generateSigningKey() {
  const keyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = keyPair.publicKey.export({ format: "jwk" });
  const publicJwk: EcPublicJwk = { kty: exported.kty!, crv: exported.crv!, x: exported.x!, y: exported.y! };
  const privateKeyPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { publicJwk, keyId: jwkThumbprint(publicJwk), privateKeyPem };
}

export function workloadIdentityService(db: Db, issuerOrigin: string | null) {
  async function publishedKeys(companyId: string) {
    return db.select().from(workloadIdentityKeys)
      .where(and(
        eq(workloadIdentityKeys.companyId, companyId),
        inArray(workloadIdentityKeys.status, PUBLISHED_STATUSES),
      ))
      .orderBy(desc(workloadIdentityKeys.createdAt));
  }

  return {
    async describe(companyId: string): Promise<WorkloadIdentityDescriptor> {
      const keys = (await publishedKeys(companyId)).map(toSummary);
      if (!issuerOrigin) return { enabled: false, issuer: null, jwksUri: null, metadataUrl: null, keys };
      return { enabled: true, ...workloadIdentityLocations(issuerOrigin, companyId), keys };
    },

    async publicJwks(companyId: string) {
      if (!issuerOrigin) return null;
      const rows = await publishedKeys(companyId);
      if (rows.length === 0) return null;
      return {
        keys: rows.map((row) => ({ ...row.publicJwk, kid: row.keyId, alg: WORKLOAD_IDENTITY_KEY_ALGORITHM, use: "sig" })),
      };
    },

    async publicMetadata(companyId: string) {
      if (!issuerOrigin) return null;
      const rows = await publishedKeys(companyId);
      if (rows.length === 0) return null;
      const { issuer, jwksUri } = workloadIdentityLocations(issuerOrigin, companyId);
      return { issuer, jwks_uri: jwksUri };
    },

    async rotate(companyId: string, actor: WorkloadIdentityRotationActor): Promise<WorkloadIdentityKeySummary> {
      const publications: ActivityPublication[] = [];
      const created = await db.transaction(async (tx) => {
        const [company] = await tx.select({ id: companies.id }).from(companies)
          .where(eq(companies.id, companyId)).for("update");
        if (!company) throw notFound("Company not found");
        const companyKeys = (status: "active" | "retiring") => and(
          eq(workloadIdentityKeys.companyId, companyId), eq(workloadIdentityKeys.status, status),
        );
        await tx.update(workloadIdentityKeys).set({ status: "retired", retiredAt: new Date() })
          .where(companyKeys("retiring"));
        const [previous] = await tx.update(workloadIdentityKeys).set({ status: "retiring" })
          .where(companyKeys("active")).returning({ keyId: workloadIdentityKeys.keyId });
        const signingKey = generateSigningKey();
        const encrypted = await localEncryptedProvider.createSecret({ value: signingKey.privateKeyPem });
        const [row] = await tx.insert(workloadIdentityKeys).values({
          companyId,
          keyId: signingKey.keyId,
          algorithm: WORKLOAD_IDENTITY_KEY_ALGORITHM,
          publicJwk: signingKey.publicJwk,
          privateKeyMaterial: encrypted.material,
          status: "active",
        }).returning();
        const { publication } = await persistActivity(tx as unknown as Db, {
          companyId,
          ...actor,
          action: previous ? "workload_identity.key_rotated" : "workload_identity.key_created",
          entityType: "company",
          entityId: companyId,
          details: { keyId: signingKey.keyId, previousKeyId: previous?.keyId ?? null, algorithm: WORKLOAD_IDENTITY_KEY_ALGORITHM },
        });
        publications.push(publication);
        return row;
      });
      for (const publication of publications) publishActivity(publication);
      return toSummary(created);
    },
  };
}
