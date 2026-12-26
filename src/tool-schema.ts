import type {
	Icon,
	McpServer,
	ScopeChallengeHandler,
	StandardSchemaWithJSON,
	ToolAnnotations,
	ToolCallback
} from '@modelcontextprotocol/server';

const CACHED_TOOL_SCHEMA = Symbol('kofra.cachedToolSchema');

export type CachedToolSchema<Input = unknown, Output = Input> = StandardSchemaWithJSON<
	Input,
	Output
> & {
	readonly [CACHED_TOOL_SCHEMA]: true;
};

export interface CachedToolConfig<
	InputArgs extends CachedToolSchema | undefined = undefined,
	OutputArgs extends CachedToolSchema = CachedToolSchema
> {
	title?: string;
	description?: string;
	inputSchema?: InputArgs;
	outputSchema?: OutputArgs;
	annotations?: ToolAnnotations;
	icons?: Icon[];
	scopeChallenge?: ScopeChallengeHandler;
	_meta?: Record<string, unknown>;
}

export function cacheToolSchema<Input, Output>(
	schema: StandardSchemaWithJSON<Input, Output>
): CachedToolSchema<Input, Output> {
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
	return Object.freeze({
		[CACHED_TOOL_SCHEMA]: true as const,
		'~standard': Object.freeze({
			...standard,
			jsonSchema: Object.freeze({
				input: cacheConversion(standard.jsonSchema.input),
				output: cacheConversion(standard.jsonSchema.output)
			})
		})
	});
}

function assertCachedSchema(name: string, field: 'inputSchema' | 'outputSchema', schema: unknown) {
	if (schema === undefined) return;
	if (typeof schema !== 'object' || schema === null || !(CACHED_TOOL_SCHEMA in schema)) {
		throw new TypeError(
			`Tool "${name}" ${field} must be created with cacheToolSchema(...) at module scope.`
		);
	}
}

export function registerTool<
	OutputArgs extends CachedToolSchema = CachedToolSchema,
	InputArgs extends CachedToolSchema | undefined = undefined
>(
	server: McpServer,
	name: string,
	config: CachedToolConfig<InputArgs, OutputArgs>,
	cb: ToolCallback<InputArgs>
): void {
	assertCachedSchema(name, 'inputSchema', config.inputSchema);
	assertCachedSchema(name, 'outputSchema', config.outputSchema);
	server.registerTool(name, config, cb);
}
