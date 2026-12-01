#!/usr/bin/env node
// Shared QA fixture: seed a private QMD model cache from already-verified bytes.
// Three consumers: the checkout-install test, the release-local-install test, and
// container validation (via the tiny CLI below). Clone/copy only: plain file
// copies, never hardlinks, downloads, model acquisition, or terms acceptance.
// The target full digest is the authority, so the source needs no receipt and
// no bypass flag exists. Only the two content-addressed filenames derived from
// the caller's pinned module are ever written; anything else fails closed.
// Fresh targets only: an existing non-empty directory is never clobbered.
import { createHash } from "node:crypto";
import { constants, createReadStream, existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function seedValidatedModelCache({ assets, sourceDir, targetDir }) {
  if (!assets?.PINNED_QMD_MODELS?.length || typeof assets.pinnedModelFileName !== "function"
    || typeof assets.modelFileIdentity !== "function" || typeof assets.modelReceipt !== "function"
    || typeof assets.pinnedPairReceiptName !== "function") {
    throw new Error("seed fixture needs the model-assets module namespace (PINNED_QMD_MODELS plus pin helpers)");
  }
  if (!sourceDir || !existsSync(sourceDir) || !lstatSync(sourceDir).isDirectory()) {
    throw new Error(`QMD fixture model source is missing: ${sourceDir ?? "(unset)"}; acquire pinned models via explicit model setup first`);
  }
  if (existsSync(targetDir)) {
    if (!lstatSync(targetDir).isDirectory() || readdirSync(targetDir).length > 0) {
      throw new Error(`QMD fixture target must be fresh and empty, never an existing cache: ${targetDir}`);
    }
  } else {
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
  }
  const sourceRoot = realpathSync(sourceDir);
  const targetRoot = realpathSync(targetDir);
  const proofs = [];
  const files = [];
  for (const asset of assets.PINNED_QMD_MODELS) {
    // The name locates the selected asset; the copied bytes must still pass its pin.
    const source = path.join(sourceRoot, assets.pinnedModelFileName(asset));
    if (!existsSync(source)) throw new Error(`QMD fixture lacks pinned ${asset.role} file: ${source}; run explicit model setup first`);
    assets.modelFileIdentity(source, asset.sizeBytes);
    const destination = path.join(targetRoot, assets.pinnedModelFileName(asset));
    await copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const before = assets.modelFileIdentity(destination, asset.sizeBytes);
    const check = createHash("sha256");
    let bytes = 0;
    for await (const chunk of createReadStream(destination)) {
      bytes += chunk.length;
      if (bytes > asset.sizeBytes) throw new Error(`QMD fixture copy grew during verification: ${destination}`);
      check.update(chunk);
    }
    if (check.digest("hex") !== asset.sha256) throw new Error(`QMD fixture copy failed digest: ${destination}`);
    const after = assets.modelFileIdentity(destination, asset.sizeBytes);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error(`QMD fixture copy changed during verification: ${destination}`);
    proofs.push(before);
    files.push(destination);
  }
  await writeFile(
    path.join(targetRoot, assets.pinnedPairReceiptName(assets.PINNED_QMD_MODELS)),
    JSON.stringify(assets.modelReceipt(assets.PINNED_QMD_MODELS, proofs)) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  return { targetDir: targetRoot, files };
}

function flag(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const assetsPath = flag("--assets");
    const sourceDir = flag("--source");
    const targetDir = flag("--target");
    if (!assetsPath || !sourceDir || !targetDir || process.argv.includes("--help")) {
      throw new Error("usage: seed-validated-models.mjs --assets <model-assets.js> --source <verified-bytes-dir> --target <fresh-empty-dir>");
    }
    const assets = await import(pathToFileURL(path.resolve(assetsPath)).href);
    const result = await seedValidatedModelCache({ assets, sourceDir, targetDir });
    console.log(JSON.stringify({ ok: true, ...result }));
  } catch (error) {
    console.error(`seed-validated-models: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
