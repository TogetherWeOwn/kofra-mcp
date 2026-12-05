import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';

/**
 * Stateless HTTP creates a fresh MCP server for each request. Reuse the JSON
 * Schema for each fixed tool schema while leaving validation with Zod.
 */
export function cacheToolSchema<Input, Output>(schema: StandardSchemaWithJSON<Input, Output>) {
	const standard = schema['~standard'];
	const cacheConversion = (convert: typeof standard.jsonSchema.input) => {
		let cached: ReturnType<typeof convert> | undefined;
		return (options: Parameters<typeof convert>[0]) => {
			// This is the SDK's default conversion. Other callers may supply
			// options that change the JSON Schema.
			if (options.target !== 'draft-2020-12' || options.libraryOptions !== undefined)
				return convert(options);
			return (cached ??= convert(options));
		};
	};
	return {
		'~standard': {
			...standard,
			jsonSchema: {
				input: cacheConversion(standard.jsonSchema.input),
				output: cacheConversion(standard.jsonSchema.output)
			}
		}
	};
}
