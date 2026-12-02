// Shrink a phone photo in the browser before it is uploaded: about 1600 px on the longer side and
// a JPEG of roughly 400 KB, still sharp enough to read every line of a bill. PDFs and small images
// are left alone; if anything goes wrong the original file is used.

export const MAX_SIDE = 1600;
export const TARGET_BYTES = 400 * 1024;
const SHRINKABLE = ['image/jpeg', 'image/png', 'image/webp'];

/** Width and height that fit inside max × max, keeping the shape; never enlarges. */
export function fitWithin(width: number, height: number, max = MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** A JPEG, PNG or WEBP photo bigger than the target is worth shrinking. */
export function shouldCompress(type: string, size: number): boolean {
  return SHRINKABLE.includes(type) && size > TARGET_BYTES;
}

/** The file name with a .jpg ending. */
export function jpegName(name: string): string {
  return `${name.replace(/\.[^./]+$/, '')}.jpg`;
}

/** The photo as a smaller JPEG, or the original file when it is not a photo, already small, or shrinking fails. */
export async function compressImage(file: File): Promise<File> {
  if (!shouldCompress(file.type, file.size) || typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.fillStyle = '#fff'; // a transparent PNG gets a white page, not black
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    let blob: Blob | null = null;
    for (const quality of [0.75, 0.6, 0.45]) {
      blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= TARGET_BYTES) break;
    }
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], jpegName(file.name), { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return file;
  }
}
