import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { cacheToolSchema } from '../src/tool-schema';

describe('tool schema conversion cache', () => {
	it('reuses the SDK conversion independently for inputs and outputs', () => {
		const standard = z.strictObject({ label: z.string().default('untitled') })['~standard'];
		const input = vi.fn(standard.jsonSchema.input);
		const output = vi.fn(standard.jsonSchema.output);
		const cached = cacheToolSchema({ '~standard': { ...standard, jsonSchema: { input, output } } })[
			'~standard'
		];
		const options = { target: 'draft-2020-12' } as const;

		const inputSchema = cached.jsonSchema.input(options);
		const outputSchema = cached.jsonSchema.output(options);
		expect(inputSchema).toEqual(standard.jsonSchema.input(options));
		expect(outputSchema).toEqual(standard.jsonSchema.output(options));
		expect(inputSchema).not.toEqual(outputSchema);
		expect(cached.jsonSchema.input(options)).toBe(inputSchema);
		expect(cached.jsonSchema.output(options)).toBe(outputSchema);
		expect(input).toHaveBeenCalledTimes(1);
		expect(output).toHaveBeenCalledTimes(1);
		expect(cached.validate({})).toEqual({ value: { label: 'untitled' } });
		expect(cached.validate({ label: 123 })).toHaveProperty('issues');
	});

	it('passes alternate conversion options through to Zod', () => {
		const schema = z.strictObject({ label: z.string() });
		const { input } = cacheToolSchema(schema)['~standard'].jsonSchema;
		const normal = input({ target: 'draft-2020-12' });

		for (const options of [
			{ target: 'draft-07' },
			{ target: 'draft-2020-12', libraryOptions: { metadata: z.registry() } }
		] as const) {
			expect(input(options)).toEqual(schema['~standard'].jsonSchema.input(options));
			expect(input(options)).not.toBe(normal);
		}
	});
});
