import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { detectImageType } from "./image-bytes";
import { privateImageUploadIdentity } from "./private-images";

const pixel = () => sharp({ create: { width: 2, height: 2, channels: 3, background: "#336699" } });

test("real JPEG, PNG and WebP files are recognized whatever type was declared", async () => {
  const samples = {
    "image/jpeg": await pixel().jpeg().toBuffer(),
    "image/png": await pixel().png().toBuffer(),
    "image/webp": await pixel().webp().toBuffer(),
  };
  for (const [type, bytes] of Object.entries(samples)) {
    assert.equal(await detectImageType(new File([new Uint8Array(bytes)], "photo.png", { type: "image/png" })), type);
  }
});

test("other formats and truncated files are refused even when declared as an image", async () => {
  const samples: Array<Buffer> = [
    await pixel().gif().toBuffer(),
    await pixel().tiff().toBuffer(),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    Buffer.from("RIFF\0\0\0\0WAVE"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    Buffer.alloc(0),
  ];
  for (const bytes of samples) {
    const file = new File([new Uint8Array(bytes)], "photo.png", { type: "image/png" });
    assert.equal(await detectImageType(file), null);
    await assert.rejects(privateImageUploadIdentity(file), /Use a JPEG, PNG, or WebP image/);
  }
});
