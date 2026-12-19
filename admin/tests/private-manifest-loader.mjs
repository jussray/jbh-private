import { readFile } from "node:fs/promises";
import { resolve, isAbsolute } from "node:path";

const allowed = new Set(["vendor-prospects.json", "vendor-selection-intent.json"]);

export async function readPrivateManifest(name) {
  if (!allowed.has(name)) throw new Error("Unknown private manifest");
  const directory = process.env.JBH_PRIVATE_MANIFEST_DIR;
  if (directory && !isAbsolute(directory)) throw new Error("Private manifest directory must be absolute");
  // Transitional local path; remove once authenticated CI hydration is verified.
  return readFile(resolve(directory || "data", name), "utf8");
}
