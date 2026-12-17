import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, check, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export type WorkloadIdentityKeyStatus = "active" | "retiring" | "retired";

export const workloadIdentityKeys = pgTable("workload_identity_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  keyId: text("key_id").notNull(),
  algorithm: text("algorithm").$type<"ES256">().notNull(),
  publicJwk: jsonb("public_jwk").$type<Record<string, string>>().notNull(),
  privateKeyMaterial: jsonb("private_key_material").$type<Record<string, unknown>>().notNull(),
  status: text("status").$type<WorkloadIdentityKeyStatus>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
}, (table) => ({
  companyKey: uniqueIndex("workload_identity_keys_company_key_idx").on(table.companyId, table.keyId),
  oneActive: uniqueIndex("workload_identity_keys_one_active_idx").on(table.companyId).where(sql`${table.status} = 'active'`),
  algorithmCheck: check("workload_identity_keys_algorithm_check", sql`${table.algorithm} = 'ES256'`),
  statusCheck: check("workload_identity_keys_status_check", sql`${table.status} IN ('active', 'retiring', 'retired')`),
}));
