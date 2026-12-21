#!/usr/bin/env node
/**
 * Release & merge-integrity gate for SENDO-BACKEND.
 *
 * Runs automatically on every `npm run build` (including Render deploys) and in CI.
 * Protects production against:
 *   1. Bad merges that silently drop security, finance, EOD, or errand modules.
 *   2. Regression of EOD daily-pulse validation back to legacy count-only fields.
 *   3. Reintroduction of hardcoded OTP backdoors ("123456") or OTP debug leaks in responses.
 *   4. Duplicate Supabase migration version prefixes.
 *   5. Merge commits that delete >5 tracked files from either parent without `[allow-mass-delete]`.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const failures = [];

const REQUIRED_FILES = [
    '.github/workflows/ci.yml',
    'src/common/security/adminAccess.ts',
    'src/common/utils/deliveryPricing.ts',
    'src/common/utils/withdrawalHold.ts',
    'src/common/utils/twoPersonApproval.ts',
    'src/common/utils/kyc.ts',
    'src/common/utils/bankChange.ts',
    'src/common/utils/payout.ts',
    'src/modules/admin/admin.finance.service.ts',
    'src/modules/admin/balanceAdjustment.service.ts',
    'src/modules/admin/payout.service.ts',
    'src/modules/eod/eod.validation.ts',
    'src/modules/eod/leaderboard.ts',
    'src/modules/eod/services/eodPickers.service.ts',
    'src/modules/eod/services/reportEditAudit.service.ts',
    'src/modules/errands/errand.routes.ts',
];

for (const rel of REQUIRED_FILES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
        failures.push(`Missing critical file: ${rel}`);
    }
}

// EOD contract check
const eodValidationPath = path.join(ROOT, 'src/modules/eod/eod.validation.ts');
if (fs.existsSync(eodValidationPath)) {
    const src = fs.readFileSync(eodValidationPath, 'utf8');
    if (!src.includes('merchant_signed_up_ids') || !src.includes('courier_recruited_ids')) {
        failures.push(
            'EOD regression: src/modules/eod/eod.validation.ts is missing merchant_signed_up_ids or courier_recruited_ids.',
        );
    }
}

// Auth OTP backdoor check
const authDir = path.join(ROOT, 'src/modules/auth');
if (fs.existsSync(authDir)) {
    for (const entry of fs.readdirSync(authDir)) {
        if (!entry.endsWith('.ts')) continue;
        const abs = path.join(authDir, entry);
        const src = fs.readFileSync(abs, 'utf8');
        if (/['"`]123456['"`]/.test(src) || /isDefaultOTP/.test(src)) {
            failures.push(`Security regression: hardcoded default OTP bypass found in src/modules/auth/${entry}`);
        }
        if (/OTP generated \(Debug\)/i.test(src)) {
            failures.push(`Security regression: OTP code leaked in API response in src/modules/auth/${entry}`);
        }
    }
}

// Supabase migration prefix uniqueness check
const migrationsDir = path.join(ROOT, 'supabase/migrations');
if (fs.existsSync(migrationsDir)) {
    const byVersion = new Map();
    for (const file of fs.readdirSync(migrationsDir)) {
        if (!file.endsWith('.sql')) continue;
        const version = file.split('_')[0];
        if (!/^\d+$/.test(version)) continue;
        const list = byVersion.get(version) || [];
        list.push(file);
        byVersion.set(version, list);
    }
    for (const [version, files] of byVersion.entries()) {
        if (files.length > 1) {
            failures.push(`Duplicate Supabase migration version ${version}: ${files.join(', ')}`);
        }
    }
}

// Merge-commit mass-deletion check (runs whenever git history has both parents, e.g. CI fetch-depth: 0)
try {
    const commitLine = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const hashes = commitLine.split(/\s+/).filter(Boolean);
    if (hashes.length >= 3) {
        const message = execFileSync('git', ['log', '-1', '--format=%B', 'HEAD'], {
            cwd: ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (!message.includes('[allow-mass-delete]')) {
            const parents = hashes.slice(1);
            for (const parent of parents) {
                try {
                    const deletedOut = execFileSync(
                        'git',
                        ['diff', '--name-only', '--diff-filter=D', parent, 'HEAD'],
                        { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
                    ).trim();
                    const deleted = deletedOut ? deletedOut.split(/\r?\n/).filter(Boolean) : [];
                    if (deleted.length > 5) {
                        failures.push(
                            `Merge commit HEAD deleted ${deleted.length} files present in parent ${parent.slice(0, 7)} ` +
                                `(first 5: ${deleted.slice(0, 5).join(', ')}). ` +
                                `If intentional, include [allow-mass-delete] in the merge commit message.`,
                        );
                    }
                } catch {
                    // Shallow clone without parent objects — skip parent diff
                }
            }
        }
    }
} catch {
    // Git unavailable in container build — skip git parent check
}

if (failures.length > 0) {
    console.error('\n[RELEASE GATE FAILED]');
    for (const msg of failures) {
        console.error(`  - ${msg}`);
    }
    console.error('');
    process.exit(1);
}

console.log('[release-gate] Critical surfaces, security invariants, and migrations verified.');
