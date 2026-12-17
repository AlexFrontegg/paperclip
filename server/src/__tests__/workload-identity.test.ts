import { createPublicKey, randomUUID, sign, verify, type JsonWebKey } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, companies, closeRegisteredClients, createDb, workloadIdentityKeys, type Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { workloadIdentityPublicRoutes, workloadIdentityRoutes } from "../routes/workload-identity.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import { parseWorkloadIdentityIssuerOrigin } from "../services/workload-identity/keys.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const ISSUER_ORIGIN = "https://wip.paperclip.test";
const externalTestDatabase = resolveExternalTestDatabaseUrl("PAPERCLIP_WORKLOAD_IDENTITY_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalTestDatabase ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("parseWorkloadIdentityIssuerOrigin", () => {
  it("is disabled when unset and normalizes a bare https origin", () => {
    expect(parseWorkloadIdentityIssuerOrigin(undefined)).toBeNull();
    expect(parseWorkloadIdentityIssuerOrigin("  ")).toBeNull();
    expect(parseWorkloadIdentityIssuerOrigin("https://wip.example.com/")).toBe("https://wip.example.com");
  });

  it.each([
    "http://wip.example.com",
    "https://wip.example.com/issuer",
    "https://wip.example.com?tenant=a",
    "https://user:pass@wip.example.com",
    "not a url",
  ])("rejects %s", (value) => {
    expect(() => parseWorkloadIdentityIssuerOrigin(value)).toThrow();
  });
});

type BoardActor = { source: "local_implicit" | "session"; companyIds: string[] };

describeEmbeddedPostgres("workload identity keys", () => {
  let db: Db;
  let database: { connectionString: string; cleanup: () => Promise<void> };
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "paperclip-workload-identity-"));
    vi.stubEnv("PAPERCLIP_HOME", directory);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "");
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(directory, "master.key"));
    database = externalTestDatabase
      ? { connectionString: externalTestDatabase, cleanup: () => closeRegisteredClients(externalTestDatabase) }
      : await startEmbeddedPostgresTestDatabase("paperclip-workload-identity-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await database?.cleanup();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  async function createCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Workload identity ${companyId.slice(0, 8)}`,
      issuePrefix: `W${companyId.slice(0, 4).toUpperCase()}`,
      defaultResponsibleUserId: "workload-identity-owner",
    });
    return companyId;
  }

  function buildApp(issuerOrigin: string | null, actor: BoardActor) {
    const app = express();
    app.use(workloadIdentityPublicRoutes(db, issuerOrigin));
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", ...actor };
      next();
    });
    app.use("/api", workloadIdentityRoutes(db, issuerOrigin));
    app.use(errorHandler);
    return app;
  }

  const adminOf = (companyId: string): BoardActor => ({ source: "local_implicit", companyIds: [companyId] });

  it("stays disabled without an issuer origin", async () => {
    const companyId = await createCompany();
    const app = buildApp(null, adminOf(companyId));

    const descriptor = await request(app).get(`/api/companies/${companyId}/workload-identity`);
    expect(descriptor.status).toBe(200);
    expect(descriptor.body).toEqual({ enabled: false, issuer: null, jwksUri: null, metadataUrl: null, keys: [] });

    const rotation = await request(app).post(`/api/companies/${companyId}/workload-identity/keys/rotate`);
    expect(rotation.status).toBe(409);
    expect(await request(app).get(`/wip/c/${companyId}/jwks.json`).then((res) => res.status)).toBe(404);
    expect(await db.select().from(workloadIdentityKeys).where(eq(workloadIdentityKeys.companyId, companyId))).toHaveLength(0);
  });

  it("publishes nothing until the first key is created", async () => {
    const companyId = await createCompany();
    const app = buildApp(ISSUER_ORIGIN, adminOf(companyId));

    expect((await request(app).get(`/wip/c/${companyId}/jwks.json`)).status).toBe(404);
    expect((await request(app).get(`/.well-known/oauth-authorization-server/wip/c/${companyId}`)).status).toBe(404);
    expect((await request(app).get("/wip/c/not-a-uuid/jwks.json")).status).toBe(404);

    const descriptor = await request(app).get(`/api/companies/${companyId}/workload-identity`);
    expect(descriptor.body).toEqual({
      enabled: true,
      issuer: `${ISSUER_ORIGIN}/wip/c/${companyId}`,
      jwksUri: `${ISSUER_ORIGIN}/wip/c/${companyId}/jwks.json`,
      metadataUrl: `${ISSUER_ORIGIN}/.well-known/oauth-authorization-server/wip/c/${companyId}`,
      keys: [],
    });
  });

  it("creates a key, publishes its public half and keeps the private half usable", async () => {
    const companyId = await createCompany();
    const app = buildApp(ISSUER_ORIGIN, adminOf(companyId));

    const created = await request(app).post(`/api/companies/${companyId}/workload-identity/keys/rotate`);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ algorithm: "ES256", status: "active" });

    const metadata = await request(app).get(`/.well-known/oauth-authorization-server/wip/c/${companyId}`);
    expect(metadata.status).toBe(200);
    expect(metadata.body).toEqual({
      issuer: `${ISSUER_ORIGIN}/wip/c/${companyId}`,
      jwks_uri: `${ISSUER_ORIGIN}/wip/c/${companyId}/jwks.json`,
    });
    const appendedMetadata = await request(app).get(`/wip/c/${companyId}/.well-known/openid-configuration`);
    expect(appendedMetadata.body).toEqual(metadata.body);

    const jwks = await request(app).get(`/wip/c/${companyId}/jwks.json`);
    expect(jwks.status).toBe(200);
    expect(jwks.headers["cache-control"]).toBe("public, max-age=300");
    expect(jwks.body.keys).toHaveLength(1);
    const [publishedKey] = jwks.body.keys as Array<JsonWebKey & { kid: string; alg: string; use: string }>;
    expect(publishedKey).toMatchObject({ kty: "EC", crv: "P-256", kid: created.body.keyId, alg: "ES256", use: "sig" });
    expect(publishedKey).not.toHaveProperty("d");

    const [stored] = await db.select().from(workloadIdentityKeys).where(eq(workloadIdentityKeys.companyId, companyId));
    const privateKeyPem = await localEncryptedProvider.resolveVersion({ material: stored.privateKeyMaterial, externalRef: null });
    const payload = Buffer.from("workload identity signing check");
    const signature = sign("sha256", payload, { key: privateKeyPem, dsaEncoding: "ieee-p1363" });
    const verificationKey = createPublicKey({ key: publishedKey, format: "jwk" });
    expect(verify("sha256", payload, { key: verificationKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);

    const activity = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, "workload_identity.key_created"),
    ));
    expect(activity).toHaveLength(1);
    expect(JSON.stringify(activity[0].details)).not.toContain("PRIVATE KEY");
  });

  it("rotates by publishing the previous key until the next rotation retires it", async () => {
    const companyId = await createCompany();
    const app = buildApp(ISSUER_ORIGIN, adminOf(companyId));
    const rotate = () => request(app).post(`/api/companies/${companyId}/workload-identity/keys/rotate`);

    const first = (await rotate()).body.keyId as string;
    const second = (await rotate()).body.keyId as string;
    const afterSecond = await request(app).get(`/wip/c/${companyId}/jwks.json`);
    expect(afterSecond.body.keys.map((key: { kid: string }) => key.kid)).toEqual([second, first]);

    const rotatedActivity = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, "workload_identity.key_rotated"),
    ));
    expect(rotatedActivity[0]?.details).toMatchObject({ keyId: second, previousKeyId: first });

    const third = (await rotate()).body.keyId as string;
    const afterThird = await request(app).get(`/wip/c/${companyId}/jwks.json`);
    expect(afterThird.body.keys.map((key: { kid: string }) => key.kid)).toEqual([third, second]);

    const descriptor = await request(app).get(`/api/companies/${companyId}/workload-identity`);
    expect(descriptor.body.keys.map((key: { status: string }) => key.status)).toEqual(["active", "retiring"]);
    const [retired] = await db.select().from(workloadIdentityKeys).where(eq(workloadIdentityKeys.keyId, first));
    expect(retired.status).toBe("retired");
    expect(retired.retiredAt).not.toBeNull();
  });

  it("keeps exactly one active key under concurrent rotations", async () => {
    const companyId = await createCompany();
    const app = buildApp(ISSUER_ORIGIN, adminOf(companyId));
    const responses = await Promise.all(Array.from({ length: 4 }, () =>
      request(app).post(`/api/companies/${companyId}/workload-identity/keys/rotate`)));
    expect(responses.map((response) => response.status)).toEqual([201, 201, 201, 201]);
    const active = await db.select().from(workloadIdentityKeys).where(and(
      eq(workloadIdentityKeys.companyId, companyId), eq(workloadIdentityKeys.status, "active"),
    ));
    expect(active).toHaveLength(1);
  });

  it("keeps companies isolated and requires connection management permission to rotate", async () => {
    const companyId = await createCompany();
    const otherCompanyId = await createCompany();
    await request(buildApp(ISSUER_ORIGIN, adminOf(companyId))).post(`/api/companies/${companyId}/workload-identity/keys/rotate`);

    const member = buildApp(ISSUER_ORIGIN, { source: "session", companyIds: [companyId] });
    expect((await request(member).post(`/api/companies/${companyId}/workload-identity/keys/rotate`)).status).toBe(403);
    expect((await request(member).get(`/api/companies/${otherCompanyId}/workload-identity`)).status).toBe(403);
    expect((await request(member).get(`/wip/c/${otherCompanyId}/jwks.json`)).status).toBe(404);
  });
});
