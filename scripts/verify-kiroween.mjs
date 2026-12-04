import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const root = process.cwd();
const errors = [];

const checked = [];

const checkFile = (rel) => {
  checked.push(rel);
  if (!fs.existsSync(path.join(root, rel))) {
    errors.push(`Missing required file: ${rel}`);
  }
};

checkFile('LICENSE');
checkFile('README.md');
checkFile('.kiro/steering/product.md');
checkFile('.kiro/steering/architecture-invariants.md');
checkFile('.kiro/steering/tech.md');
checkFile('.kiro/steering/ui-design.md');
checkFile('packages/donors/assets/manifest.json');
checkFile('packages/web/src/assets/art/confidential-boardroom.webp');
checkFile('packages/web/src/assets/art/ghost-vessel.webp');
checkFile('packages/web/src/assets/art/chimera-spine.webp');

// Verify .kiro (and its settings/specs subdirectories) are NOT ignored by git
for (const target of ['.kiro', '.kiro/settings', '.kiro/specs']) {
  checked.push(`${target} is not gitignored`);
  try {
    const ignored = execSync(`git check-ignore ${target}`, { cwd: root, stdio: 'pipe' }).toString().trim();
    if (ignored) {
      errors.push(`${target} MUST NOT be gitignored (matched: ${ignored})`);
    }
  } catch {
    // exit code 1 means NOT ignored — this is what we want
  }
}

if (errors.length > 0) {
  console.error('❌ Kiroween compliance check failed:');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log('Checked:');
for (const c of checked) console.log(`  - ${c}`);
console.log('✅ Kiroween 2026 compliance guard passed.');
