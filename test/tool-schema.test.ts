import { Client } from '@modelcontextprotocol/client';
import {
	InMemoryTransport,
	McpServer,
	type StandardSchemaWithJSON
} from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createServer } from '../src/server';
import { cacheToolSchema, registerTool, type CachedToolSchema } from '../src/tool-schema';

function instrumentedSchema<Input, Output>(schema: StandardSchemaWithJSON<Input, Output>) {
	const standard = schema['~standard'];
	const input = vi.fn(standard.jsonSchema.input);
	const output = vi.fn(standard.jsonSchema.output);
	return {
		schema: { '~standard': { ...standard, jsonSchema: { input, output } } },
		input,
		output
	};
}

const emptyHandler = async () => ({ content: [] });
const emptyTransport: typeof fetch = async () => new Response('{}', { status: 200 });
const absentSchema = (): CachedToolSchema | undefined => undefined;

async function listToolsOverSdk(server: McpServer) {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: 'test-client', version: '0.0.1' });
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	try {
		return await client.listTools();
	} finally {
		await Promise.all([client.close(), server.close()]);
	}
}

describe('tool schema conversion cache', () => {
	it('reuses the SDK conversion independently for inputs and outputs', () => {
		const standard = z.strictObject({ label: z.string().default('untitled') })['~standard'];
		const { schema, input, output } = instrumentedSchema(
			z.strictObject({ label: z.string().default('untitled') })
		);
		const cached = cacheToolSchema(schema)['~standard'];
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

	it('reuses conversions across repeated SDK registrations, aliases, fallbacks, and tool calls', async () => {
		const inputProbe = instrumentedSchema(z.strictObject({ query: z.string() }));
		const outputProbe = instrumentedSchema(z.strictObject({ ok: z.boolean() }));
		const cachedInput = cacheToolSchema(inputProbe.schema);
		const cachedOutput = cacheToolSchema(outputProbe.schema);

		const buildServer = (fallback?: CachedToolSchema<{ query: string }, { query: string }>) => {
			const server = new McpServer({ name: 'test', version: '0.0.1' });
			const options = {
				description: 'Echo a query',
				inputSchema: fallback ?? cachedInput,
				outputSchema: cachedOutput
			};
			const alias = options;
			const registered = registerTool(server, 'echo', alias, async ({ query }) => ({
				content: [{ type: 'text', text: query }],
				structuredContent: { ok: true }
			}));
			expect(registered).toBeUndefined();
			return server;
		};

		const first = await listToolsOverSdk(buildServer());
		const second = await listToolsOverSdk(buildServer(cachedInput));

		expect(first.tools).toEqual(second.tools);
		expect(inputProbe.input).toHaveBeenCalledTimes(1);
		expect(outputProbe.output).toHaveBeenCalledTimes(1);

		const callServer = buildServer();
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const client = new Client({ name: 'test-client', version: '0.0.1' });
		await Promise.all([callServer.connect(serverTransport), client.connect(clientTransport)]);
		try {
			const reply = await client.callTool({ name: 'echo', arguments: { query: 'hi' } });
			expect(reply.structuredContent).toEqual({ ok: true });
		} finally {
			await Promise.all([client.close(), callServer.close()]);
		}
		expect(inputProbe.input).toHaveBeenCalledTimes(1);
		expect(outputProbe.output).toHaveBeenCalledTimes(1);
	});

	it('rejects uncached schemas, raw shapes, alias mutations, and forged wrappers', () => {
		const server = new McpServer({ name: 'test', version: '0.0.1' });
		const rawSchema = z.strictObject({ slug: z.string() });
		const rawShape = { slug: z.string() };
		const shared = cacheToolSchema(rawSchema);
		const forged = { '~standard': rawSchema['~standard'] };

		expect(() =>
			registerTool(
				server,
				'raw_input',
				{
					// @ts-expect-error -- raw Zod schema must be wrapped with cacheToolSchema
					inputSchema: rawSchema
				},
				emptyHandler
			)
		).toThrow(TypeError);

		expect(() =>
			registerTool(
				server,
				'raw_shape',
				{
					// @ts-expect-error -- raw Zod shape must be wrapped with cacheToolSchema
					inputSchema: rawShape
				},
				emptyHandler
			)
		).toThrow(TypeError);

		expect(() =>
			registerTool(
				server,
				'raw_output',
				{
					// @ts-expect-error -- raw output schema must be wrapped with cacheToolSchema
					outputSchema: rawSchema
				},
				emptyHandler
			)
		).toThrow(TypeError);

		const options: { inputSchema: StandardSchemaWithJSON } = { inputSchema: shared };
		const alias = options;
		options.inputSchema = rawSchema;
		expect(() =>
			registerTool(
				server,
				'mutated_alias',
				// @ts-expect-error -- mutated alias widens inputSchema out of CachedToolSchema
				alias,
				emptyHandler
			)
		).toThrow(TypeError);

		const fallback = absentSchema() ?? rawShape;
		expect(() =>
			registerTool(
				server,
				'raw_fallback',
				{
					// @ts-expect-error -- fallback raw shape is not a CachedToolSchema
					inputSchema: fallback
				},
				emptyHandler
			)
		).toThrow(TypeError);

		expect(() =>
			registerTool(
				server,
				'forged_input',
				{
					inputSchema: forged as unknown as CachedToolSchema
				},
				emptyHandler
			)
		).toThrow(TypeError);

		const overwritten = Object.assign({}, { inputSchema: shared }, { inputSchema: rawSchema });
		expect(() => registerTool(server, 'assigned_input', overwritten, emptyHandler)).toThrow(
			TypeError
		);

		const mutated = { inputSchema: shared };
		Object.assign(mutated, { inputSchema: rawSchema });
		expect(() => registerTool(server, 'mutated_assign_input', mutated, emptyHandler)).toThrow(
			TypeError
		);
	});

	it('shares every shipped tool schema conversion across repeated createServer calls', async () => {
		const workspace = {
			token: 'tok_test',
			origin: 'https://api.kofra.app',
			transport: emptyTransport
		};
		const registrations = new Map<
			string,
			Array<{ inputSchema?: unknown; outputSchema?: unknown }>
		>();
		const spy = vi.spyOn(McpServer.prototype, 'registerTool');
		try {
			const firstServer = createServer(workspace);
			const secondServer = createServer(workspace);
			for (const [name, config] of spy.mock.calls) {
				const list = registrations.get(name) ?? [];
				list.push({ inputSchema: config.inputSchema, outputSchema: config.outputSchema });
				registrations.set(name, list);
			}

			const firstList = await listToolsOverSdk(firstServer);
			const secondList = await listToolsOverSdk(secondServer);

			expect(firstList.tools).toEqual(secondList.tools);
			expect(firstList.tools.length).toBe(13);
			expect(registrations.size).toBe(13);

			for (const [name, calls] of registrations) {
				expect(calls, `tool ${name} registered twice`).toHaveLength(2);
				const first = calls[0];
				const second = calls[1];
				expect(first?.inputSchema).toBe(second?.inputSchema);
				expect(first?.outputSchema).toBe(second?.outputSchema);

				const inputSchema = first?.inputSchema as StandardSchemaWithJSON | undefined;
				if (inputSchema) {
					const a = inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
					const b = inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
					expect(b).toBe(a);
				}
				const outputSchema = first?.outputSchema as StandardSchemaWithJSON | undefined;
				if (outputSchema) {
					const a = outputSchema['~standard'].jsonSchema.output({ target: 'draft-2020-12' });
					const b = outputSchema['~standard'].jsonSchema.output({ target: 'draft-2020-12' });
					expect(b).toBe(a);
				}
			}
		} finally {
			spy.mockRestore();
		}
	});
});
