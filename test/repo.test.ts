import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url).href);

const COPIED_F7 = {
	'tools/f7/check.mjs': '5a6912d63864434a9e9a793c8887f58c33fdb9e4f1334b2ba422d793519c4cf0',
	'tools/f7/terms.json': '4d71673c3d943483c2feda70ed4d79e9e441ee6e918d3d1fdaefbce70c5ca93b',
	'tools/f7/allow.json': 'df829e89d1027f680dadb524471c2caec8887a63c17bc3692464cee19af9f277'
};

it('keeps tools/f7 byte-identical to its copy from kofra-api', () => {
	const hashes = Object.fromEntries(
		Object.keys(COPIED_F7).map((path) => [
			path,
			createHash('sha256')
				.update(readFileSync(join(ROOT, path)))
				.digest('hex')
		])
	);
	expect(
		hashes,
		'tools/f7 is copied from kofra-api. Change it there, copy check.mjs, terms.json and allow.json here unchanged, then update these hashes.'
	).toEqual(COPIED_F7);
});

it('keeps local secrets and the pnpm store out of git, and release code in it', () => {
	const ignored = execFileSync(
		'git',
		[
			'check-ignore',
			'--no-index',
			'.dev.vars',
			'.dev.vars.production',
			'.env',
			'.pnpm-store/v10/index',
			'tools/release/new.mjs'
		],
		{ cwd: ROOT, encoding: 'utf8' }
	);
	expect(ignored.trim().split('\n')).toEqual([
		'.dev.vars',
		'.dev.vars.production',
		'.env',
		'.pnpm-store/v10/index'
	]);
	expect(
		execFileSync('git', ['ls-files', '--', '.dev.vars*', '.env*'], { cwd: ROOT })
	).toHaveLength(0);
});

it('runs tests without retries', async () => {
	const configs = await Promise.all([import('../vite.config'), import('../vitest.config')]);
	for (const { default: config } of configs) expect(config.test?.retry ?? 0).toBe(0);
});

function setupFixture(vp: string) {
	const dir = mkdtempSync(join(tmpdir(), 'kofra-mcp-setup-'));
	const project = join(dir, 'project');
	const worktree = join(dir, 'worktree');
	const bin = join(dir, 'bin');
	mkdirSync(join(worktree, 'scripts'), { recursive: true });
	mkdirSync(project);
	mkdirSync(bin);
	copyFileSync(
		join(ROOT, 'scripts', 'setup-worktree.ts'),
		join(worktree, 'scripts', 'setup-worktree.ts')
	);
	writeFileSync(join(bin, 'vp'), `#!/bin/sh\n${vp}`, { mode: 0o755 });
	const args = [join(worktree, 'scripts', 'setup-worktree.ts')];
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, T3CODE_PROJECT_ROOT: project };
	return { dir, project, worktree, args, env };
}

// POSIX only: the stand-in for vp is a shell script.
describe.skipIf(process.platform === 'win32')('scripts/setup-worktree.ts', () => {
	it('installs with a frozen lockfile and never replaces a real env file', () => {
		const { dir, project, worktree, args, env } = setupFixture(
			'echo "$@" > vp-args\nmkdir -p node_modules\necho {} > node_modules/.modules.yaml\n'
		);
		try {
			writeFileSync(join(project, '.env'), 'MAIN=1\n');
			writeFileSync(join(worktree, '.env'), 'LOCAL=1\n');
			const setup = () => spawnSync(process.execPath, args, { env, encoding: 'utf8' });
			expect(setup().status).toBe(0);
			expect(readFileSync(join(worktree, 'vp-args'), 'utf8')).toBe('i --frozen-lockfile\n');
			expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('LOCAL=1\n');
			rmSync(join(worktree, '.env'));
			symlinkSync(join(dir, 'gone'), join(worktree, '.env'));
			expect(setup().status).toBe(0);
			expect(readlinkSync(join(worktree, '.env'))).toBe(join(project, '.env'));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('leaves a failed marker when cancelled during the install', async () => {
		// Dash runs vp under the shell it kills, while Bash replaces itself with vp, so vp ends on
		// TERM or when its shell is gone. A background child keeps the install output open after that.
		const { dir, worktree, args, env } = setupFixture(
			[
				'echo installing',
				'vp=$$',
				'(while kill -0 $vp 2>/dev/null; do sleep 0.05; done; sleep 0.2; touch installer-gone) &',
				"trap 'exit 143' TERM",
				'for i in $(seq 100); do kill -0 $PPID 2>/dev/null || break; sleep 0.05; done',
				''
			].join('\n')
		);
		try {
			const setup = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
			await once(setup.stdout, 'data');
			setup.kill('SIGTERM');
			await once(setup, 'exit');
			expect(existsSync(join(worktree, 'installer-gone'))).toBe(true);
			expect(readdirSync(join(worktree, '.t3'))).toEqual(['setup-failed']);
			expect(readFileSync(join(worktree, '.t3', 'setup-failed'), 'utf8')).toContain(
				'Cancelled by SIGTERM.'
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
