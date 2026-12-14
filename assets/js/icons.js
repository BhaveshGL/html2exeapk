// Makes the icon pictures for the Windows app and the Android app from one picture the visitor chooses.
import { ANDROID_DENSITY, EXE_ICON_SIZES } from "../engine/h2e-engine.js";

export async function loadPicture(file) {
  try {
    return await createImageBitmap(file);
  } catch {
    // some formats (like .ico in some browsers) need an <img>
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

const W = (img) => img.naturalWidth || img.width;
const H = (img) => img.naturalHeight || img.height;

function makeCanvas(n) {
  const c = document.createElement("canvas");
  c.width = c.height = n;
  return c;
}

/** Square canvas with the picture fitted inside (transparent around it), scaled down in steps for sharp small icons. */
function fitted(img, size) {
  let src = img, w = W(img), h = H(img);
  while (Math.max(w, h) > size * 2) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w / 2));
    c.height = Math.max(1, Math.round(h / 2));
    const x = c.getContext("2d");
    x.imageSmoothingQuality = "high";
    x.drawImage(src, 0, 0, c.width, c.height);
    src = c; w = c.width; h = c.height;
  }
  const out = makeCanvas(size);
  const ctx = out.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  const s = Math.min(size / w, size / h);
  ctx.drawImage(src, (size - w * s) / 2, (size - h * s) / 2, w * s, h * s);
  return out;
}

async function png(canvas) {
  const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}

function hasTransparency(img) {
  const c = fitted(img, 64);
  const d = c.getContext("2d").getImageData(0, 0, 64, 64).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
  return false;
}

export async function exeIcons(img) {
  const out = {};
  for (const s of EXE_ICON_SIZES) out[s] = await png(fitted(img, s));
  return out;
}

export async function androidIcons(img) {
  const transparent = hasTransparency(img);
  const out = {};
  for (const [dens, f] of Object.entries(ANDROID_DENSITY)) {
    out[`${dens}/ic_launcher`] = await png(fitted(img, Math.round(48 * f)));
    const n = Math.round(108 * f);
    const bg = makeCanvas(n);
    const b = bg.getContext("2d");
    if (transparent) {
      b.fillStyle = "#ffffff";
      b.fillRect(0, 0, n, n);
    } else {
      // blurred, enlarged copy of the picture behind it
      const cover = Math.max(n / W(img), n / H(img)) * 1.1;
      b.filter = `blur(${Math.round(n / 18)}px)`;
      b.drawImage(img, (n - W(img) * cover) / 2, (n - H(img) * cover) / 2, W(img) * cover, H(img) * cover);
    }
    out[`${dens}/ic_launcher_bg`] = await png(bg);
    const fg = makeCanvas(n);
    const s = Math.round(n * (transparent ? 0.62 : 0.7));
    fg.getContext("2d").drawImage(fitted(img, s), (n - s) / 2, (n - s) / 2);
    out[`${dens}/ic_launcher_fg`] = await png(fg);
  }
  return out;
}

export function previewUrl(img) {
  return fitted(img, 128).toDataURL("image/png");
}
