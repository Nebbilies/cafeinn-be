import { v2 as cloudinary } from 'cloudinary';
import { ApiError } from '../../common/api-error.ts';
import type { ImageInput } from './image-input.ts';

function uploader() {
  if (!process.env.CLOUDINARY_URL) throw new ApiError(503, 'IMAGE_STORAGE_UNAVAILABLE');
  // The SDK can be imported before the server loads its local .env file.
  if (!cloudinary.config().cloud_name) cloudinary.config(true);
  const config = cloudinary.config();
  if (!config.cloud_name || !config.api_key || !config.api_secret) throw new ApiError(503, 'IMAGE_STORAGE_UNAVAILABLE');
  return cloudinary.uploader;
}

export const cloudinaryStore = {
  async upload(publicId: string, input: ImageInput): Promise<string> {
    const client = uploader();
    return new Promise((resolve, reject) => {
      const stream = client.upload_stream({
        public_id: publicId, resource_type: 'image', overwrite: false,
        allowed_formats: ['jpg', 'jpeg', 'png', 'webp'], timeout: 20_000,
      }, (error, result) => {
        if (error || result?.public_id !== publicId || !result.secure_url?.startsWith('https://res.cloudinary.com/')) {
          reject(new ApiError(error?.http_code === 400 ? 400 : 502,
            error?.http_code === 400 ? 'IMAGE_INVALID' : 'IMAGE_STORAGE_FAILED'));
          return;
        }
        resolve(result.secure_url);
      });
      stream.on('error', () => reject(new ApiError(502, 'IMAGE_STORAGE_FAILED')));
      stream.end(input.bytes);
    });
  },
  async remove(publicId: string) {
    const result = await uploader().destroy(publicId, { resource_type: 'image', invalidate: true });
    if (result.result !== 'ok' && result.result !== 'not found') throw new ApiError(502, 'IMAGE_STORAGE_FAILED');
  },
};
