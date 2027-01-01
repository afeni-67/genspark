#!/usr/bin/env node
/**
 * Cloudflare bundle prep.
 *
 * tr46 (used by the MongoDB connection string parser) imports "punycode/" with
 * a trailing slash. Nitro's unenv alias maps "punycode" to a single file, so
 * the trailing slash makes Rolldown treat that file as a directory and the
 * build fails. Point the import at the normal bare specifier instead.
 */
import { readFileSync, writeFileSync } from "node:fs";

const targets = ["node_modules/tr46/index.js"];

for (const file of targets) {
  try {
    const src = readFileSync(file, "utf8");
    if (!src.includes('require("punycode/")')) continue;
    writeFileSync(file, src.replaceAll('require("punycode/")', 'require("punycode")'));
    console.log(`[patch-cloudflare] patched ${file}`);
  } catch (err) {
    console.warn(`[patch-cloudflare] skipped ${file}: ${err?.message || err}`);
  }
}
