import crypto from 'node:crypto';
import { Elysia } from 'elysia';
import { and, eq, ilike, or } from 'drizzle-orm';
import { getDb, isPetugas } from '../../lib/db';
import * as schema from '../../lib/schema';
import { generateStoreSlug } from '../../lib/modules/stores';
import { invalidateCache } from '../../lib/cache';
import { DEFAULT_PRODUCT_IMAGE } from '../../lib/constants';
import { getEnv } from '../../lib/neon';
import { isSafeMediaUrl } from '../../lib/security';
import { formatPhoneForWhatsApp, isValidIndonesianPhone, slugify } from '../../lib/utils';
import { jsonError, jsonResponse, resolveRequestUser } from '../context';

export interface PekaranganAssetPayload {
  pilar_kategori: string;
  nama_komoditas: string;
  jumlah_estimasi: number;
  estimasi_harga?: number;
  foto_url?: string;
  media_tanam?: string;
  catatan_produksi?: string;
  publish_to_mamasar?: boolean;
}

export interface PekaranganSyncPayload {
  nama_lengkap: string;
  nama_panggilan?: string;
  nomor_wa: string;
  mwc_zone?: string;
  ranting?: string;
  rt_rw?: string;
  alamat_catatan?: string;
  assets?: PekaranganAssetPayload[];
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

async function isPekaranganSyncAuthorized(request: Request): Promise<boolean> {
  const syncSecret = getEnv('PEKARANGAN_SYNC_SECRET');
  const authHeader = request.headers.get('authorization') || '';
  if (syncSecret && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const expected = Buffer.from(syncSecret);
    const actual = Buffer.from(token);
    if (expected.length === actual.length && crypto.timingSafeEqual(expected, actual)) {
      return true;
    }
  }

  const user = await resolveRequestUser(request);
  return Boolean(user && isPetugas(user));
}

export const pekaranganRoutes = new Elysia({ name: 'routes:pekarangan', prefix: '/pekarangan' })
  /**
   * Endpoint sinkronisasi data dari aplikasi Pekarangan (Fase 3: Jembatan Data Hulu-Hilir)
   * Menyerap produk olahan surplus Pilar 4 (Rumah Produksi Pekarangan / RPP) menjadi etalase UMKM Mamasar
   */
  .post('/sync', async ({ request, body }) => {
    try {
      if (!(await isPekaranganSyncAuthorized(request))) {
        return jsonResponse(
          { success: false, message: 'Akses ditolak. Diperlukan token sinkronisasi atau akun petugas.' },
          401
        );
      }

      const data = (body || {}) as PekaranganSyncPayload;
      if (!data.nama_lengkap || !data.nomor_wa) {
        return jsonResponse(
          { success: false, message: 'Nama lengkap dan nomor WhatsApp warga wajib disertakan.' },
          400
        );
      }

      if (!isValidIndonesianPhone(data.nomor_wa)) {
        return jsonResponse(
          { success: false, message: 'Nomor WhatsApp tidak valid. Gunakan format nomor HP Indonesia yang aktif.' },
          400
        );
      }

      const cleanPhone = formatPhoneForWhatsApp(data.nomor_wa);
      const db = getDb();

      // 1. Tentukan Zona MWC
      let zoneId = 1; // Default MWC Kota Sumenep
      if (data.mwc_zone) {
        const cleanZone = escapeIlikePattern(data.mwc_zone.replace(/^MWC\s*/i, '').trim());
        const zoneSlugPattern = escapeIlikePattern(slugify(data.mwc_zone));
        const zoneMatch = await db
          .select({ id: schema.zones.id })
          .from(schema.zones)
          .where(
            or(
              ilike(schema.zones.name, `%${cleanZone}%`),
              ilike(schema.zones.slug, `%${zoneSlugPattern}%`)
            )
          )
          .limit(1);
        if (zoneMatch.length > 0) {
          zoneId = zoneMatch[0].id;
        }
      }

      // 2. Filter aset yang merupakan olahan RPP atau diminta dipublikasikan ke Mamasar
      const rppAssets = (data.assets || []).filter((a) => {
        const pilar = (a.pilar_kategori || '').toLowerCase();
        return (
          pilar.includes('rumah produksi') ||
          pilar.includes('rpp') ||
          a.publish_to_mamasar === true
        );
      });

      if (rppAssets.length === 0) {
        return jsonResponse({
          success: true,
          message: 'Data pekarangan diterima. Tidak ada produk olahan surplus (RPP) yang dipublikasikan ke pasar Mamasar.',
          data: {
            phone: cleanPhone,
            rppCount: 0,
          },
        });
      }

      // 3. Buat atau temukan toko UMKM berdasarkan nomor WhatsApp
      const existingStores = await db
        .select({ id: schema.umkm.id, name: schema.umkm.name, slug: schema.umkm.slug })
        .from(schema.umkm)
        .where(eq(schema.umkm.phone, cleanPhone))
        .limit(1);

      let targetUmkmId: number;
      let targetUmkmName: string;
      let isNewStore = false;

      if (existingStores.length > 0) {
        targetUmkmId = existingStores[0].id;
        targetUmkmName = existingStores[0].name;
      } else {
        isNewStore = true;
        targetUmkmName = `Dapur RPP ${data.nama_lengkap.trim()}`;
        const storeSlug = generateStoreSlug(targetUmkmName);
        const fullAddress = `${data.alamat_catatan ? data.alamat_catatan + ', ' : ''}RT ${data.rt_rw || '-'}`;

        const [createdStore] = await db
          .insert(schema.umkm)
          .values({
            name: targetUmkmName,
            slug: storeSlug,
            phone: cleanPhone,
            zone_id: zoneId,
            ranting: data.ranting || null,
            address: fullAddress,
            is_verified: 0, // Draf verifikasi petugas
            other_legalities: 'Binaan Rumah Produksi Pekarangan (RPP) Warga NU',
          })
          .returning({ id: schema.umkm.id, name: schema.umkm.name });

        targetUmkmId = createdStore.id;
      }

      // 4. Masukkan produk olahan surplus RPP (cegah duplikasi berdasarkan nama komoditas di toko yang sama)
      const createdProducts = [];
      let skippedDuplicates = 0;

      for (const asset of rppAssets) {
        const prodName = (asset.nama_komoditas || '').trim();
        if (!prodName) continue;

        const [existingProd] = await db
          .select({ id: schema.products.id })
          .from(schema.products)
          .where(
            and(
              eq(schema.products.umkm_id, targetUmkmId),
              ilike(schema.products.name, escapeIlikePattern(prodName))
            )
          )
          .limit(1);

        if (existingProd) {
          skippedDuplicates++;
          continue;
        }

        const uniqueSlug = `${slugify(prodName)}-${Date.now().toString(36)}-${Math.floor(Math.random() * 900 + 100)}`;

        let category = 'Makanan & Minuman';
        const lowerName = prodName.toLowerCase();
        if (lowerName.includes('jamu') || lowerName.includes('toga') || lowerName.includes('herbal')) {
          category = 'Herbal & Jamu';
        }

        const rawPrice = Number(asset.estimasi_harga);
        const price = Number.isFinite(rawPrice) && rawPrice > 0 ? Math.round(rawPrice) : 15000;
        const imageUrl =
          asset.foto_url && isSafeMediaUrl(asset.foto_url) ? asset.foto_url : DEFAULT_PRODUCT_IMAGE;

        const [createdProd] = await db
          .insert(schema.products)
          .values({
            umkm_id: targetUmkmId,
            name: prodName,
            slug: uniqueSlug,
            price,
            category,
            description: `Produk olahan surplus Rumah Produksi Pekarangan (RPP) keluarga Warga NU. Bahan alami higienis hasil pekarangan lestari. ${asset.catatan_produksi || ''}`.trim(),
            image_url: imageUrl,
            stock_status: 'ready',
            production_capacity: asset.catatan_produksi || `${asset.jumlah_estimasi} batch panen berkala`,
          })
          .returning({ id: schema.products.id, name: schema.products.name, slug: schema.products.slug });

        createdProducts.push(createdProd);
      }

      if (createdProducts.length > 0 || isNewStore) {
        invalidateCache('products:');
        invalidateCache('stores:');
      }

      return jsonResponse({
        success: true,
        message: isNewStore
          ? `Toko binaan RPP dan ${createdProducts.length} produk olahan berhasil didaftarkan di Mamasar!`
          : createdProducts.length > 0
            ? `${createdProducts.length} produk olahan baru berhasil ditambahkan ke toko Anda di Mamasar!`
            : 'Semua komoditas RPP tersebut sudah terdaftar di toko Anda.',
        data: {
          storeId: targetUmkmId,
          storeName: targetUmkmName,
          isNewStore,
          productsCount: createdProducts.length,
          skippedDuplicates,
          claimUrl: '/buka-toko',
        },
      });
    } catch (err) {
      return jsonError(500, 'Gagal menghubungkan data pekarangan ke Mamasar.', err);
    }
  });
