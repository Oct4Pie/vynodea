#!/usr/bin/env node

import { execSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();

// 1. Run git diff --check
console.log('Checking: git diff --check...');
try {
  execSync('git diff --check', { stdio: 'inherit', cwd: ROOT_DIR });
  console.log('✓ git diff --check passed.');
} catch (error) {
  console.error('✗ git diff --check failed.');
  process.exit(1);
}

console.log('Checking: git diff --check HEAD~1..HEAD...');
try {
  execSync('git diff --check HEAD~1..HEAD', { stdio: 'inherit', cwd: ROOT_DIR });
  console.log('✓ git diff --check HEAD~1..HEAD passed.');
} catch (error) {
  console.error('✗ git diff --check HEAD~1..HEAD failed.');
  process.exit(1);
}

// 2. Check for generated web JS files outside apps/web/dist
console.log('\nChecking for generated web JS files outside apps/web/dist...');
const webDir = path.join(ROOT_DIR, 'apps/web');

async function checkWebJsFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'node_modules') {
        continue;
      }
      await checkWebJsFiles(fullPath);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      console.error(`✗ Found JavaScript file outside dist: ${fullPath}`);
      process.exit(1);
    }
  }
}

try {
  await checkWebJsFiles(webDir);
  console.log('✓ No generated web JS files found outside apps/web/dist.');
} catch (error) {
  console.error(`✗ Error scanning apps/web: ${error.message}`);
  process.exit(1);
}

// 3. Warn or fail on source files over a threshold (1000 lines), excluding generated/dist
console.log('\nChecking source file line counts (limit: 1000 lines)...');
const LIMIT = 1000;

// The allowlist contains exceptional files that are allowed to exceed the size limit.
// Each entry must be an object containing 'path' and a non-empty 'reason'.
const ALLOWLIST = [
  // { path: path.join(ROOT_DIR, 'apps/web/src/exceptional-file.ts'), reason: 'Exceptional reason' }
];

const SOURCE_DIRS = [
  path.join(ROOT_DIR, 'apps/server/src'),
  path.join(ROOT_DIR, 'apps/web/src'),
  path.join(ROOT_DIR, 'apps/cli/src'),
  path.join(ROOT_DIR, 'packages/shared/src')
];

async function scanFiles(dir, fileList = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      await scanFiles(fullPath, fileList);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name);
      if (['.ts', '.tsx', '.js', '.jsx'].includes(ext)) {
        fileList.push(fullPath);
      }
    }
  }
  return fileList;
}

let exceededCount = 0;
for (const dir of SOURCE_DIRS) {
  try {
    const files = await scanFiles(dir);
    for (const file of files) {
      const content = await fs.readFile(file, 'utf8');
      const lines = content.split('\n').length;
      if (lines > LIMIT) {
        const allowedEntry = ALLOWLIST.find(entry => entry.path === file);
        if (allowedEntry) {
          if (!allowedEntry.reason || allowedEntry.reason.trim() === '') {
            console.error(`✗ Allowlist entry for ${path.relative(ROOT_DIR, file)} is missing a reason.`);
            exceededCount++;
          } else {
            console.log(`⚠ File ${path.relative(ROOT_DIR, file)} has ${lines} lines (Allowed via allowlist: "${allowedEntry.reason}")`);
          }
        } else {
          console.error(`✗ File ${path.relative(ROOT_DIR, file)} has ${lines} lines, exceeding the ${LIMIT} line limit.`);
          exceededCount++;
        }
      }
    }
  } catch (error) {
    console.error(`Error scanning ${dir}: ${error.message}`);
  }
}

if (exceededCount > 0) {
  console.error(`\n✗ Architecture check failed: ${exceededCount} files exceed the line limit.`);
  process.exit(1);
} else {
  console.log('✓ All source files conform to size guidelines.');
}

console.log('\n✓ All architecture checks passed successfully!');
