'use strict';

// Copies staged root production dependencies (@laihoe/demoparser2, playwright-core)
// into resources/app-server/node_modules after electron-builder unpacks the app,
// because electron-builder's default extraResources glob skips nested node_modules folders.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

exports.default = async function afterPack(context) {
  const stagedNodeModules = path.join(__dirname, '.pack-stage', 'app-server', 'node_modules');
  const targetNodeModules = path.join(context.appOutDir, 'resources', 'app-server', 'node_modules');

  if (!fs.existsSync(stagedNodeModules)) {
    throw new Error(`[afterPack] Missing staged node_modules: ${stagedNodeModules}`);
  }

  await fsp.rm(targetNodeModules, { recursive: true, force: true });
  await fsp.cp(stagedNodeModules, targetNodeModules, { recursive: true, dereference: true });

  for (const pkg of ['@laihoe/demoparser2', 'playwright-core']) {
    const pkgDir = path.join(targetNodeModules, pkg);
    if (!fs.existsSync(pkgDir)) {
      throw new Error(`[afterPack] Required dependency missing after copy: ${pkgDir}`);
    }
  }
  console.log(`[afterPack] Copied runtime node_modules to ${targetNodeModules}`);
};
