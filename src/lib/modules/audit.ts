import { and, desc, eq } from 'drizzle-orm';
import * as schema from '../schema';
import { getDb } from '../client';
import type { AuditLogEntry } from './types';

type DbExecutor = Pick<ReturnType<typeof getDb>, 'insert'>;

export async function recordAuditLog(
  params: {
    actorUserId?: number | null;
    action: string;
    targetType: string;
    targetId?: number | null;
    metadata?: Record<string, unknown>;
  },
  executor?: DbExecutor
): Promise<void> {
  const runner = executor ?? getDb();
  await runner.insert(schema.auditLog).values({
    actor_user_id: params.actorUserId ?? null,
    action: params.action,
    target_type: params.targetType,
    target_id: params.targetId ?? null,
    metadata_json: params.metadata ? JSON.stringify(params.metadata) : null,
  });
}

export async function getRecentAuditLogs(limit = 50): Promise<AuditLogEntry[]> {
  const rows = await getDb()
    .select()
    .from(schema.auditLog)
    .orderBy(desc(schema.auditLog.created_at))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    actor_user_id: r.actor_user_id ?? undefined,
    action: r.action,
    target_type: r.target_type,
    target_id: r.target_id ?? undefined,
    metadata_json: r.metadata_json ?? undefined,
    created_at: r.created_at!.toISOString(),
  }));
}

export async function getAuditLogsByActor(actorUserId: number, limit = 30): Promise<AuditLogEntry[]> {
  const rows = await getDb()
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.actor_user_id, actorUserId))
    .orderBy(desc(schema.auditLog.created_at))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    actor_user_id: r.actor_user_id ?? undefined,
    action: r.action,
    target_type: r.target_type,
    target_id: r.target_id ?? undefined,
    metadata_json: r.metadata_json ?? undefined,
    created_at: r.created_at!.toISOString(),
  }));
}

export interface BusinessDevelopmentRequestItem {
  id: number;
  umkmId: number | null;
  storeName: string;
  storeSlug: string | null;
  storePhone: string | null;
  ownerName: string;
  zoneId: number | null;
  zoneName: string;
  reason: string;
  obstacles: string[];
  otherObstacle: string | null;
  createdAt: string;
}

export async function getBusinessDevelopmentRequests(
  zoneId?: number | null,
  limit = 100
): Promise<BusinessDevelopmentRequestItem[]> {
  const conditions = [eq(schema.auditLog.action, 'business_development_request')];
  if (zoneId) {
    conditions.push(eq(schema.umkm.zone_id, zoneId));
  }

  const rows = await getDb()
    .select({
      id: schema.auditLog.id,
      target_id: schema.auditLog.target_id,
      metadata_json: schema.auditLog.metadata_json,
      created_at: schema.auditLog.created_at,
      store_name: schema.umkm.name,
      store_slug: schema.umkm.slug,
      store_phone: schema.umkm.phone,
      store_zone_id: schema.umkm.zone_id,
      zone_name: schema.zones.name,
      owner_name: schema.users.name,
    })
    .from(schema.auditLog)
    .leftJoin(schema.umkm, eq(schema.auditLog.target_id, schema.umkm.id))
    .leftJoin(schema.zones, eq(schema.umkm.zone_id, schema.zones.id))
    .leftJoin(schema.users, eq(schema.auditLog.actor_user_id, schema.users.id))
    .where(and(...conditions))
    .orderBy(desc(schema.auditLog.created_at))
    .limit(limit);

  return rows.map((r) => {
    let meta: Record<string, unknown> = {};
    if (r.metadata_json) {
      try {
        meta = JSON.parse(r.metadata_json);
      } catch {}
    }
    const obstacles = Array.isArray(meta.obstacles)
      ? meta.obstacles.map((item) => String(item))
      : [];

    return {
      id: r.id,
      umkmId: r.target_id ?? null,
      storeName: r.store_name || (typeof meta.storeName === 'string' ? meta.storeName : 'Toko UMKM'),
      storeSlug: r.store_slug ?? null,
      storePhone: r.store_phone ?? null,
      ownerName: r.owner_name || 'Pemilik Usaha',
      zoneId: r.store_zone_id ?? (typeof meta.zoneId === 'number' ? meta.zoneId : null),
      zoneName: r.zone_name || 'Sumenep',
      reason: typeof meta.reason === 'string' ? meta.reason : '',
      obstacles,
      otherObstacle: typeof meta.otherObstacle === 'string' ? meta.otherObstacle : null,
      createdAt: r.created_at ? r.created_at.toISOString() : new Date().toISOString(),
    };
  });
}
