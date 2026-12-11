import raw from '../generated/content.json' with { type: 'json' };

export interface Page {
	slug: string;
	title: string;
	description: string;
	text: string;
}

export interface ErrorEntry {
	code: string;
	status: number;
	title: string;
	retryable: boolean;
	hint: string;
	meaning: string;
	type: string;
	docs_url: string;
}

export interface SearchIndex {
	avgLength: number;
	lengths: number[];
	postings: Record<string, [number, number][]>;
}

export interface Bundle {
	source: string;
	publicBase: string;
	pages: Page[];
	index: SearchIndex;
	errors: ErrorEntry[];
	openapi: string;
	discovery: { llmsTxt: string; mcpJson: string; robotsTxt: string };
}

export const content = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Bundle;

export const pagesBySlug: ReadonlyMap<string, Page> = new Map(
	content.pages.map((p) => [p.slug, p])
);

export const errorsByCode: ReadonlyMap<string, ErrorEntry> = new Map(
	content.errors.map((e) => [e.code, e])
);
