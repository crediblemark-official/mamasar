import { asc, eq, sql } from 'drizzle-orm';
import * as schema from '../schema';
import { getDb } from '../client';
import { getOrSetCache } from '../cache';
import type { Zone } from './types';

export async function getAllZones(): Promise<(Zone & { count?: number })[]> {
  return getOrSetCache('zones:all', 60_000, async () => {
    const rows = await getDb()
      .select({
        id: schema.zones.id,
        name: schema.zones.name,
        slug: schema.zones.slug,
        count: sql<number>`count(${schema.products.id})::int`,
      })
      .from(schema.zones)
      .leftJoin(schema.umkm, eq(schema.umkm.zone_id, schema.zones.id))
      .leftJoin(schema.products, eq(schema.products.umkm_id, schema.umkm.id))
      .groupBy(schema.zones.id)
      .orderBy(asc(schema.zones.name));

    return rows.map((z) => ({
      ...z,
      count: Number(z.count ?? 0),
    }));
  });
}
