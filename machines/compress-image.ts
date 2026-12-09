// Shrinks a PNG or JPEG image into a JPEG that fits what Feishu takes, for the reply of an agent that shows an image larger than that (see
// readImageFile). Both libraries are plain JavaScript, so that the same release runs on Linux and macOS without a native build. They are the
// only packages that the client loads, and it loads them here on first use and not when it starts: the client itself runs on Node alone, and
// only a client that is run outside a release, without node_modules, lacks them, which then fails just the images that need compressing.

// The steps that are tried in turn until the result fits: the longest edge of the image in pixels and the quality of the JPEG. A card shows
// an image at the width of a screen, so 2560 pixels keep it sharp, and quality 85 is where JPEG stays visually the same for most images.
// Only a noisy image, such as a photograph of fine texture, needs the later steps.
const steps = [
  { longEdge: 2560, quality: 85 },
  { longEdge: 2560, quality: 70 },
  { longEdge: 1920, quality: 60 },
  { longEdge: 1600, quality: 50 },
  { longEdge: 1280, quality: 40 },
];
// The most pixels that are decoded. A file of at most 50 MB can hold far more pixels than that (a compressed PNG can describe a plain
// image of billions of pixels), and decoding it would take all the memory of the machine.
const maxPixels = 64 * 1000 * 1000;
type Pixels = { width: number; height: number; data: Uint8Array };

export class CannotCompress extends Error {}

async function loadCodecs() {
  try {
    const [png, jpegModule] = await Promise.all([import('pngjs'), import('jpeg-js')]);
    return { PNG: png.PNG, jpeg: jpegModule.default };
  } catch {
    throw new CannotCompress('这台机器的客户端没有装压缩图片用的依赖');
  }
}
type Codecs = Awaited<ReturnType<typeof loadCodecs>>;

function decodePng({ PNG }: Codecs, file: Buffer): Pixels {
  // The size is in the IHDR chunk, 16 bytes in: the 8 of the signature, the 4 of the length and the 4 of the name of the chunk.
  if (file.length < 24) throw new CannotCompress('文件不完整');
  if (file.readUInt32BE(16) * file.readUInt32BE(20) > maxPixels) throw new CannotCompress('像素太多');
  const { width, height, data } = PNG.sync.read(file);
  return { width, height, data };
}

function decodeJpeg({ jpeg }: Codecs, file: Buffer): Pixels {
  const { width, height, data } = jpeg.decode(file, {
    useTArray: true,
    formatAsRGBA: true,
    maxResolutionInMP: maxPixels / 1000000,
  });
  return { width, height, data };
}

// Puts the pixels on a white background, because JPEG has no transparency and a transparent pixel that is only turned opaque would show as
// black or as whatever colour its invisible content has.
function flattenOnWhite(image: Pixels) {
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 255) continue;
    for (let channel = 0; channel < 3; channel++) {
      data[i + channel] = Math.round((data[i + channel] * alpha + 255 * (255 - alpha)) / 255);
    }
    data[i + 3] = 255;
  }
}

// The image at the given size, each new pixel being the average of the pixels that it covers, which keeps thin lines and text legible
// where picking every n-th pixel would drop them.
function shrink(image: Pixels, width: number, height: number): Pixels {
  const data = new Uint8Array(width * height * 4);
  const scaleX = image.width / width;
  const scaleY = image.height / height;
  for (let y = 0; y < height; y++) {
    const fromY = Math.floor(y * scaleY);
    const toY = Math.max(fromY + 1, Math.min(image.height, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < width; x++) {
      const fromX = Math.floor(x * scaleX);
      const toX = Math.max(fromX + 1, Math.min(image.width, Math.ceil((x + 1) * scaleX)));
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let sy = fromY; sy < toY; sy++) {
        for (let sx = fromX; sx < toX; sx++) {
          const at = (sy * image.width + sx) * 4;
          red += image.data[at];
          green += image.data[at + 1];
          blue += image.data[at + 2];
        }
      }
      const count = (toY - fromY) * (toX - fromX);
      const out = (y * width + x) * 4;
      data[out] = Math.round(red / count);
      data[out + 1] = Math.round(green / count);
      data[out + 2] = Math.round(blue / count);
      data[out + 3] = 255;
    }
  }
  return { width, height, data };
}

// The image as a JPEG of at most maxBytes, from the bytes of a PNG (isPng) or of a JPEG. It throws CannotCompress, with a reason for the
// owner, when the file does not decode or does not fit even at the smallest step.
export async function compressImage(file: Buffer, isPng: boolean, maxBytes: number): Promise<Buffer> {
  const codecs = await loadCodecs();
  let image: Pixels;
  try {
    image = isPng ? decodePng(codecs, file) : decodeJpeg(codecs, file);
  } catch (e) {
    if (e instanceof CannotCompress) throw e;
    throw new CannotCompress('图片解不开');
  }
  flattenOnWhite(image);
  let shrunk = image;
  for (const { longEdge, quality } of steps) {
    const scale = Math.min(1, longEdge / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    if (width !== shrunk.width || height !== shrunk.height) shrunk = shrink(image, width, height);
    const encoded = Buffer.from(codecs.jpeg.encode(shrunk, quality).data);
    if (encoded.length <= maxBytes) return encoded;
  }
  throw new CannotCompress('压缩后仍超过 10 MB');
}
