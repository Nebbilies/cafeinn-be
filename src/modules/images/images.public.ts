import { randomUUID } from 'node:crypto';
import { ApiError } from '../../common/api-error.ts';
import { createLogger } from '../../common/logger.ts';
import { getPrisma } from '../../database/prisma.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import { cloudinaryStore } from './cloudinary-store.ts';
import { validateImage, type ImageInput } from './image-input.ts';

const prefix = 'cafeinn/images/';
const menuRendition = 'c_limit,w_480,h_360,f_auto,q_auto';
const coverRendition = 'c_limit,w_1200,h_800,f_auto,q_auto';
const logger = createLogger();
export type UploadedImage = { publicId: string; url: string };

export function imageUrl(url: string, use: 'menu' | 'cover') {
  const rendition = use === 'menu' ? menuRendition : coverRendition;
  return url.replace('/image/upload/', `/image/upload/${rendition}/`);
}

export async function withImageUpload<T>(input: ImageInput, save: (image: UploadedImage) => Promise<T>): Promise<T> {
  validateImage(input);
  const publicId = prefix + randomUUID();
  let uploaded = false;
  try {
    const url = await cloudinaryStore.upload(publicId, input);
    uploaded = true;
    return await save({ publicId, url });
  } catch (error) {
    if (uploaded) {
      try {
        if (!await getPrisma().imageAsset.findUnique({ where: { publicId } })) await cloudinaryStore.remove(publicId);
      } catch {
        logger.warn({ publicId }, 'Image upload cleanup needs reconciliation');
      }
    } else if (error instanceof ApiError && error.code === 'IMAGE_STORAGE_FAILED') {
      logger.warn({ publicId }, 'Cloudinary upload outcome needs reconciliation');
    }
    throw error;
  }
}

export function registerImage(tx: Transaction, image: UploadedImage) {
  return tx.imageAsset.create({ data: image });
}

async function lockImage(tx: Transaction, id: number) {
  await tx.$queryRaw`SELECT id FROM image_assets WHERE id = ${id} FOR UPDATE`;
}

export async function resolveCover(tx: Transaction, url: string | null | undefined, upload?: UploadedImage) {
  if (upload) {
    const asset = await registerImage(tx, upload);
    return { coverImageId: asset.id, coverImageUrl: imageUrl(asset.url, 'cover') };
  }
  const delivery = url ? new URL(url) : null;
  const cloudName = URL.parse(process.env.CLOUDINARY_URL ?? '')?.hostname;
  const uploadPath = `/${cloudName}/image/upload/`;
  if (cloudName && delivery?.hostname === 'res.cloudinary.com' &&
      delivery.pathname.startsWith(uploadPath) && delivery.pathname.includes(`/${prefix}`)) {
    const rendition = [coverRendition, menuRendition].find((value) =>
      delivery.pathname.startsWith(`${uploadPath}${value}/`));
    if (rendition) delivery.pathname = delivery.pathname.replace(`${uploadPath}${rendition}/`, uploadPath);
    const asset = await tx.imageAsset.findFirst({ where: { url: delivery.href } });
    if (!asset) throw new ApiError(400, 'IMAGE_INVALID');
    await lockImage(tx, asset.id);
    const current = await tx.imageAsset.findUnique({ where: { id: asset.id } });
    if (!current || current.retiredAt) throw new ApiError(409, 'IMAGE_CHANGED');
    return { coverImageId: current.id, coverImageUrl: imageUrl(current.url, 'cover') };
  }
  return { coverImageId: null, coverImageUrl: url ?? null };
}

export async function retireImage(id: number | null) {
  if (id === null) return;
  try {
    const publicId = await transaction(async (tx) => {
      await lockImage(tx, id);
      const image = await tx.imageAsset.findUnique({
        where: { id }, include: { _count: { select: { menuItems: true, programs: true, scheduleVersions: true } } },
      });
      if (!image || Object.values(image._count).some((count) => count > 0)) return;
      if (!image.retiredAt) await tx.imageAsset.update({ where: { id }, data: { retiredAt: new Date() } });
      return image.publicId;
    });
    if (publicId) {
      await cloudinaryStore.remove(publicId);
      await getPrisma().imageAsset.deleteMany({ where: { id, retiredAt: { not: null } } });
    }
  } catch {
    logger.warn({ imageId: id }, 'Image retirement needs retry');
  }
}
