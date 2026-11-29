import { and, eq } from 'drizzle-orm';
import * as schema from '../schema';
import { getDb } from '../client';
import { getOrSetCache, invalidateCache } from '../cache';

export async function getUserFavoriteIds(userId: number): Promise<number[]> {
  return getOrSetCache(`favorites:user:${userId}`, 30_000, async () => {
    const rows = await getDb()
      .select({ productId: schema.favorites.product_id })
      .from(schema.favorites)
      .where(eq(schema.favorites.user_id, userId));
    return rows.map((r) => r.productId);
  });
}

export async function toggleUserFavorite(userId: number, productId: number): Promise<{ favorited: boolean }> {
  const [existing] = await getDb()
    .select({ id: schema.favorites.id })
    .from(schema.favorites)
    .where(and(eq(schema.favorites.user_id, userId), eq(schema.favorites.product_id, productId)));

  if (existing) {
    await getDb().delete(schema.favorites).where(eq(schema.favorites.id, existing.id));
    invalidateCache(`favorites:user:${userId}`);
    return { favorited: false };
  } else {
    await getDb().insert(schema.favorites).values({
      user_id: userId,
      product_id: productId,
    });
    invalidateCache(`favorites:user:${userId}`);
    return { favorited: true };
  }
}

export async function syncGuestFavorites(userId: number, productIds: number[]): Promise<void> {
  if (!productIds || productIds.length === 0) return;
  const uniqueValidIds = Array.from(
    new Set(productIds.filter((pid) => typeof pid === 'number' && Number.isInteger(pid) && pid > 0))
  ).slice(0, 100);
  if (uniqueValidIds.length === 0) return;

  try {
    await getDb()
      .insert(schema.favorites)
      .values(uniqueValidIds.map((pid) => ({ user_id: userId, product_id: pid })))
      .onConflictDoNothing();
  } catch (_) {}
  invalidateCache(`favorites:user:${userId}`);
}

export async function clearUserFavorites(userId: number): Promise<boolean> {
  await getDb().delete(schema.favorites).where(eq(schema.favorites.user_id, userId));
  invalidateCache(`favorites:user:${userId}`);
  return true;
}
