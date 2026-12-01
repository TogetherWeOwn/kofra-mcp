#!/usr/bin/env node
// Copies the contract, error pages and TypeScript SDK from kofra-api, records
// the source commit, then regenerates the documentation bundle.
//
// Usage: node tools/sync-content.mjs <path to a kofra-api checkout>
//
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONTENT_DIR, generate, readText } from './generate.mjs';

/** Copies a text file with LF line endings, whatever the source checkout used. */
const copyText = (from, to) => writeFileSync(to, readText(from));

function fail(message) {
	console.error(`sync-content: ${message}`);
	process.exit(1);
}

const source = process.argv[2];
if (!source) fail('usage: node tools/sync-content.mjs <path to a kofra-api checkout>');
const root = resolve(source);
const generated = join(root, 'generated');
const sdk = 'sdk/typescript/src';
const sdkFiles = ['core.ts', 'index.ts', 'operations.ts', 'schema.ts'];
for (const f of ['openapi.json', 'errors.json', 'docs/errors']) {
	if (!existsSync(join(generated, f))) fail(`missing generated/${f} in the kofra-api checkout`);
}
for (const f of sdkFiles) {
	if (!existsSync(join(root, sdk, f))) fail(`missing ${sdk}/${f} in the kofra-api checkout`);
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const sha = git('rev-parse', 'HEAD');
if (!/^[0-9a-f]{40}$/.test(sha)) fail('could not read the kofra-api commit');
// Do not attribute bytes from a dirty tree to the recorded commit.
if (git('status', '--porcelain', '--', 'generated', sdk)) {
	fail('commit or stash kofra-api contract and SDK changes before syncing');
}

mkdirSync(join(CONTENT_DIR, 'docs'), { recursive: true });
copyText(join(generated, 'openapi.json'), join(CONTENT_DIR, 'openapi.json'));
copyText(join(generated, 'errors.json'), join(CONTENT_DIR, 'errors.json'));
const sdkOut = join(CONTENT_DIR, 'sdk');
mkdirSync(sdkOut, { recursive: true });
for (const f of sdkFiles) copyText(join(root, sdk, f), join(sdkOut, f));

const errorsOut = join(CONTENT_DIR, 'docs', 'errors');
rmSync(errorsOut, { recursive: true, force: true });
mkdirSync(errorsOut, { recursive: true });
const pages = readdirSync(join(generated, 'docs', 'errors'))
	.filter((f) => f.endsWith('.md'))
	.sort();
for (const f of pages) copyText(join(generated, 'docs', 'errors', f), join(errorsOut, f));

writeFileSync(
	join(CONTENT_DIR, 'SOURCE'),
	[
		'# Copied from TogetherWeOwn/kofra-api by tools/sync-content.mjs. Do not edit by hand.',
		'repository=TogetherWeOwn/kofra-api',
		`commit=${sha}`,
		`files=generated/openapi.json generated/errors.json generated/docs/errors/*.md ${sdk}/*.ts`,
		''
	].join('\n')
);

const { written, changed } = generate({ check: false });
console.log(
	`sync-content: copied ${pages.length} error pages and the contract at ${sha.slice(0, 12)}; ${written} generated files (${changed.length} written)`
);
