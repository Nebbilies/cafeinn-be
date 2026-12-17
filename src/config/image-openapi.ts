export function imageMultipartContent(
  fieldsDescription = 'JSON encoded request fields. Leave coverImageUrl unset or null when sending a file.',
) {
  return {
    'multipart/form-data': {
      schema: {
        type: 'object', required: ['fields', 'image'], additionalProperties: false,
        properties: {
          fields: { type: 'string', description: fieldsDescription },
          image: { type: 'string', format: 'binary', description: 'One JPEG, PNG, or WebP image, at most 5 MiB.' },
        },
      },
    },
  };
}

export const imageErrorDescriptions = {
  413: 'IMAGE_TOO_LARGE: body limit exceeded.',
  415: 'IMAGE_TYPE_UNSUPPORTED: accepted formats are JPEG, PNG and WebP.',
  502: 'IMAGE_STORAGE_FAILED: the provider could not complete upload.',
  503: 'IMAGE_STORAGE_UNAVAILABLE: upload has no configured provider.',
};
