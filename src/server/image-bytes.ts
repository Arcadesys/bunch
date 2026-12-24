export type AllowedImageType = "image/jpeg" | "image/png" | "image/webp";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];
const SIGNATURE_BYTES = 12;

function matches(bytes: Uint8Array, expected: number[], offset = 0) {
  return expected.every((value, index) => bytes[offset + index] === value);
}

/** Identify an image from its leading bytes. The uploader's declared type and file name are not evidence. */
export async function detectImageType(file: Blob): Promise<AllowedImageType | null> {
  const bytes = new Uint8Array(await file.slice(0, SIGNATURE_BYTES).arrayBuffer());
  if (matches(bytes, PNG_SIGNATURE)) return "image/png";
  if (matches(bytes, JPEG_SIGNATURE)) return "image/jpeg";
  if (matches(bytes, RIFF) && matches(bytes, WEBP, 8)) return "image/webp";
  return null;
}
