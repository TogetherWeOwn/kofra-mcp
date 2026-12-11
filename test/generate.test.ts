import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/markdown';
import { describe, expect, it } from 'vitest';
import { brokenReferences, operationPage } from '../tools/generate.mjs';

type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[] };

function visibleText(node: MarkdownNode): string {
	return node.value ?? node.children?.map(visibleText).join('') ?? '';
}

describe('generated Markdown table cells', () => {
	it('preserves rendered text and column counts by cell context', async () => {
		const name = String.raw`path\name|suffix`;
		const format = String.raw`left\|right | path\name`;
		const description = String.raw`\*literal\* \| **bold** | tail`;
		const page = operationPage(
			{},
			new Map(),
			'https://example.com',
			'/example',
			'get',
			{
				operationId: 'example',
				summary: 'Example',
				parameters: [{ name, in: 'query', schema: { type: 'string', format }, description }],
				responses: { 200: { description } }
			},
			[]
		);
		// The Markdown parser needs the dialect, not Prettier's printer settings.
		const { parse } = parsers.markdown;
		const tree: MarkdownNode = await parse(page, { parser: 'markdown' } as Parameters<
			typeof parse
		>[1]);
		const [params, responses] = tree.children?.filter((node) => node.type === 'table') ?? [];
		const paramCells = params?.children?.[1]?.children ?? [];
		const responseCells = responses?.children?.[1]?.children ?? [];
		const descriptionText = '*literal* | bold | tail';

		expect(paramCells).toHaveLength(5);
		expect(responseCells).toHaveLength(2);
		expect.soft(paramCells[0]?.children?.[0]).toMatchObject({ type: 'inlineCode', value: name });
		expect.soft(paramCells[3] && visibleText(paramCells[3])).toBe(`string (${format})`);
		expect.soft(paramCells[4] && visibleText(paramCells[4])).toBe(descriptionText);
		expect.soft(responseCells.map(visibleText)).toEqual(['200', descriptionText]);
		for (const cell of [paramCells[4], responseCells[1]]) {
			expect.soft(cell?.children?.find((node) => node.type === 'strong')).toMatchObject({
				children: [{ type: 'text', value: 'bold' }]
			});
		}
	});
});

describe('guide references', () => {
	it('reports links to missing pages or headings and fields not in the contract', () => {
		const doc = {
			components: {
				schemas: {
					Usage: { properties: { upload_24h: { $ref: '#/components/schemas/Upload' } } },
					Upload: { properties: { used_bytes: { type: 'integer' } } }
				}
			}
		};
		const pages = [
			{
				slug: 'guide',
				text: '# Guide\n\n[a](other.md#first-step) [b](other.md#gone) [c](missing.md) [d](absent.md "Title")\n\n`upload_24h.used_bytes` `upload_24h.measured`\n\n```md\n[x](example.md)\n```\n\n~~~md\n[y](elsewhere.md)\n~~~\n\n[e]: gone.md\n'
			},
			{ slug: 'other', text: '# Other\n\n## First step\n' },
			{ slug: 'api/example', text: '# Example\n\n## Parameters\n\n[p](#parameters) [q](#nope)\n' }
		];
		expect(brokenReferences(pages, doc)).toEqual([
			'guide.md links to other.md#gone, which names no heading on that page',
			'guide.md links to missing.md, which is not a bundled page',
			'guide.md links to absent.md, which is not a bundled page',
			'guide.md links to gone.md, which is not a bundled page',
			'guide.md names `upload_24h.measured`, which is not a field in content/openapi.json',
			'api/example.md links to #nope, which names no heading on that page'
		]);
	});
});

const read = (path: string) =>
	JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url).href), 'utf8'));

describe('runnable examples', () => {
	it('only plans the change in the example of every operation that has a dry run', () => {
		const doc = read('../content/openapi.json');
		const errorsByCode = new Map(
			read('../content/errors.json').errors.map((e: { code: string }) => [e.code, e] as const)
		);
		const pages = Object.entries(doc.paths as Record<string, Record<string, unknown>>).flatMap(
			([path, item]) =>
				Object.entries(item)
					.filter(([, op]) => (op as Record<string, unknown>)['x-kofra-dry-run'])
					.map(([method, op]) =>
						operationPage(
							doc,
							errorsByCode,
							'https://api.kofra.app',
							path,
							method,
							op,
							item.parameters
						)
					)
		);
		expect(pages.length).toBeGreaterThan(0);
		for (const page of pages)
			expect(page).toMatch(/^```sh\ncurl -sS -X \w+ '[^']*[?&]dry_run=true[&']/m);
	});
});

describe('sync-content', () => {
	it('refuses a kofra-api checkout with uncommitted contract changes and copies nothing', () => {
		const dir = mkdtempSync(join(tmpdir(), 'kofra-mcp-sync-'));
		try {
			const root = fileURLToPath(new URL('..', import.meta.url).href);
			for (const file of [
				'tools/generate.mjs',
				'tools/sync-content.mjs',
				'src/sanitize.ts',
				'src/tokenize.ts'
			]) {
				mkdirSync(join(dir, file, '..'), { recursive: true });
				copyFileSync(join(root, file), join(dir, file));
			}
			const api = join(dir, 'kofra-api');
			const files = [
				'generated/openapi.json',
				'generated/errors.json',
				'generated/docs/errors/bucket_not_found.md',
				...['core', 'index', 'operations', 'schema'].map((f) => `sdk/typescript/src/${f}.ts`)
			];
			for (const file of files) {
				mkdirSync(join(api, file, '..'), { recursive: true });
				writeFileSync(join(api, file), '{}\n');
			}
			const env = Object.fromEntries(
				Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
			);
			const git = (...args: string[]) =>
				execFileSync(
					'git',
					['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
					{
						cwd: api,
						env
					}
				);
			git('init', '-q');
			git('add', '.');
			git('commit', '-qm', 'contract', '--no-gpg-sign');
			writeFileSync(join(api, 'generated/openapi.json'), '{"edited": true}\n');
			const sync = spawnSync(process.execPath, [join(dir, 'tools/sync-content.mjs'), api], {
				env,
				encoding: 'utf8'
			});
			expect(sync.status).toBe(1);
			expect(sync.stderr).toContain('commit or stash kofra-api contract and SDK changes');
			expect(existsSync(join(dir, 'content'))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
