import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { conflict, forbidden } from "../errors.js";
import { accessService } from "../services/index.js";
import { workloadIdentityService } from "../services/workload-identity/keys.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

const companyIdSchema = z.uuid();

async function sendPublicDocument(res: Response, companyId: unknown, load: (companyId: string) => Promise<object | null>) {
  const parsedCompanyId = companyIdSchema.safeParse(companyId);
  const document = parsedCompanyId.success ? await load(parsedCompanyId.data) : null;
  if (!document) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.json(document);
}

/** Unauthenticated issuer documents that external authorization servers fetch. */
export function workloadIdentityPublicRoutes(db: Db, issuerOrigin: string | null) {
  const router = Router();
  const identity = workloadIdentityService(db, issuerOrigin);
  router.get("/wip/c/:companyId/jwks.json", (req, res) =>
    sendPublicDocument(res, req.params.companyId, identity.publicJwks));
  router.get([
    "/.well-known/oauth-authorization-server/wip/c/:companyId",
    "/wip/c/:companyId/.well-known/openid-configuration",
  ], (req, res) => sendPublicDocument(res, req.params.companyId, identity.publicMetadata));
  return router;
}

export function workloadIdentityRoutes(db: Db, issuerOrigin: string | null) {
  const router = Router();
  const access = accessService(db);
  const identity = workloadIdentityService(db, issuerOrigin);

  async function assertCanManageConnections(req: Request, companyId: string) {
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    if (req.actor.userId && await access.hasPermission(companyId, "user", req.actor.userId, "tools:manage_connections")) return;
    throw forbidden("Missing permission: tools:manage_connections");
  }

  router.get("/companies/:companyId/workload-identity", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    res.json(await identity.describe(companyId));
  });

  router.post("/companies/:companyId/workload-identity/keys/rotate", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCanManageConnections(req, companyId);
    if (!issuerOrigin) {
      throw conflict("Workload identity is not configured on this instance", { code: "workload_identity_disabled" });
    }
    const actor = getActorInfo(req);
    const key = await identity.rotate(companyId, {
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
    });
    res.status(201).json(key);
  });

  return router;
}
