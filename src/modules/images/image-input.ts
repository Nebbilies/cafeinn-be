import express, { type Request, type RequestHandler } from 'express';
import { ApiError } from '../../common/api-error.ts';
import { requireToken } from '../auth/auth-cookie.ts';

export const imageTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const maxImageBytes = 5 * 1024 * 1024;
export type ImageInput = { bytes: Buffer; mime: string };

export function validateImage(input: ImageInput) {
  const { bytes, mime } = input;
  if (bytes.length > maxImageBytes) throw new ApiError(413, 'IMAGE_TOO_LARGE');
  if (!imageTypes.some((type) => type === mime)) throw new ApiError(415, 'IMAGE_TYPE_UNSUPPORTED');
  const matches = {
    'image/jpeg': () => bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
    'image/png': () => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/webp': () => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
  };
  if (!matches[mime as keyof typeof matches]()) throw new ApiError(400, 'IMAGE_INVALID');
  return input;
}

function boundedBody(type: string | string[], limit: number): RequestHandler {
  const readRaw = express.raw({ type, limit, inflate: false });
  return (req, res, next) => {
    requireToken(req);
    readRaw(req, res, (error?: unknown) => {
      const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined;
      if (type === 'entity.too.large') return next(new ApiError(413, 'IMAGE_TOO_LARGE'));
      if (type === 'encoding.unsupported') return next(new ApiError(415, 'IMAGE_TYPE_UNSUPPORTED'));
      next(error);
    });
  };
}

export const readImageBody = boundedBody([...imageTypes], maxImageBytes);

export function imageBody(req: Request) {
  if (!Buffer.isBuffer(req.body)) {
    throw new ApiError(req.is([...imageTypes]) ? 400 : 415, req.is([...imageTypes]) ? 'IMAGE_INVALID' : 'IMAGE_TYPE_UNSUPPORTED');
  }
  return validateImage({ bytes: req.body, mime: String(req.headers['content-type']).split(';')[0].toLowerCase() });
}

export function eventImageBody(maxFieldsBytes = 1024 * 1024) {
  const read = boundedBody('multipart/form-data', maxImageBytes + maxFieldsBytes + 16 * 1024);
  return {
    middleware: ((req, res, next) => {
      if (!req.is('multipart/form-data')) return next();
      read(req, res, next);
    }) as RequestHandler,
    async parse(req: Request): Promise<{ fields: unknown; image?: ImageInput }> {
      if (!req.is('multipart/form-data')) return { fields: req.body };
      try {
        const request = new Request('http://localhost', {
          method: 'POST', body: new Uint8Array(req.body as Buffer),
          headers: { 'Content-Type': String(req.headers['content-type']) },
        });
        const form = await request.formData();
        const fields = form.get('fields');
        const image = form.get('image');
        if (Array.from(form).length !== 2 || typeof fields !== 'string' || !(image instanceof File)) {
          throw new ApiError(400, 'INVALID_INPUT');
        }
        if (Buffer.byteLength(fields) > maxFieldsBytes || image.size > maxImageBytes) {
          throw new ApiError(413, 'IMAGE_TOO_LARGE');
        }
        return { fields: JSON.parse(fields), image: validateImage({ mime: image.type, bytes: Buffer.from(await image.arrayBuffer()) }) };
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(400, 'INVALID_INPUT');
      }
    },
  };
}
