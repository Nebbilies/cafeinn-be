import { ApiError } from '../../common/api-error.ts';
import { transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import type { ImageInput } from '../images/image-input.ts';
import { withImageUpload, type UploadedImage } from '../images/images.public.ts';
import { EVENTS_MANAGE_PERMISSION } from './constants/program.constants.ts';

export async function saveWithProgramCover<T>(
  token: string, image: ImageInput | undefined, url: string | null | undefined,
  save: (upload?: UploadedImage) => Promise<T>,
) {
  if (!image) return save();
  if (url) throw new ApiError(400, 'INVALID_INPUT');
  await transaction((tx) => authorize(tx, token, EVENTS_MANAGE_PERMISSION));
  return withImageUpload(image, save);
}
