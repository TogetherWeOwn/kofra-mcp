import { content, type Page } from './content';
import { stripControls } from './sanitize';
import { tokenize } from './tokenize';

// BM25 parameters (the usual defaults).
const K1 = 1.2;
const B = 0.75;
const SNIPPET_CHARS = 240;
// BM25 saturates term frequency, so the build-time title weight alone lets a
// short overview page that mentions every operation outrank the page whose
// title is the query. Each query term in a page's title adds this many times
// its idf on top.
const TITLE_BOOST = 1;

// People ask about money in words the pricing and billing guide never uses
// ("free", "invoice", "fees"). A query that matches no page and holds one of
// these words is searched again with the guide's own vocabulary. Adding the
// aliases to a query that already matches would let them outrank its pages.
const COMMERCIAL_WORDS: ReadonlySet<string> = new Set([
	'card',
	'charge',
	'charged',
	'charges',
	'cost',
	'costs',
	'fee',
	'fees',
	'free',
	'invoice',
	'invoices',
	'price',
	'prices',
	'refund',
	'refunds',
	'subscribe',
	'subscription',
	'trial'
]);
const COMMERCIAL_ALIASES = ['pricing', 'billing'] as const;

export interface SearchHit {
	page: Page;
	score: number;
	snippet: string;
}

function scoreTerms(terms: ReadonlySet<string>): Map<number, number> {
	const { index, pages } = content;
	const n = pages.length;
	const scores = new Map<number, number>();
	for (const term of terms) {
		// Own properties only: a query word such as "constructor" must not
		// resolve to something inherited from Object.prototype.
		if (!Object.hasOwn(index.postings, term)) continue;
		const postings = index.postings[term];
		if (!Array.isArray(postings)) continue;
		const idf = Math.log(1 + (n - postings.length + 0.5) / (postings.length + 0.5));
		for (const [doc, tf] of postings) {
			const len = index.lengths[doc] ?? index.avgLength;
			let s = (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / index.avgLength));
			if (titleTerms(doc).has(term)) s += TITLE_BOOST * idf;
			scores.set(doc, (scores.get(doc) ?? 0) + s);
		}
	}
	return scores;
}

/**
 * Ranks pages for a free-text query with BM25 over the build-time index.
 * Ties break on slug, so the order is deterministic.
 */
export function search(query: string, limit: number): { hits: SearchHit[]; total: number } {
	let terms: ReadonlySet<string> = new Set(tokenize(query));
	let scores = scoreTerms(terms);
	if (scores.size === 0 && [...terms].some((term) => COMMERCIAL_WORDS.has(term))) {
		terms = new Set(COMMERCIAL_ALIASES);
		scores = scoreTerms(terms);
	}
	const { pages } = content;
	const ranked = [...scores]
		.map(([doc, score]) => ({ page: pages[doc] as Page, score: Math.round(score * 1e4) / 1e4 }))
		.sort((a, b) => b.score - a.score || (a.page.slug < b.page.slug ? -1 : 1));
	return {
		total: ranked.length,
		hits: ranked.slice(0, limit).map((h) => ({ ...h, snippet: snippet(h.page, terms) }))
	};
}

const titleCache = new Map<number, Set<string>>();
function titleTerms(doc: number): Set<string> {
	let t = titleCache.get(doc);
	if (!t) {
		t = new Set(tokenize(content.pages[doc]?.title ?? ''));
		titleCache.set(doc, t);
	}
	return t;
}

interface SnippetLine {
	order: number;
	text: string;
	inFence: boolean;
}

// Build each page's lookup on its first appearance in search results. The
// bundled content bounds both the number of pages and the terms per page.
const snippetIndex = new WeakMap<Page, ReadonlyMap<string, SnippetLine>>();

function indexSnippetLines(page: Page): ReadonlyMap<string, SnippetLine> {
	const firstByTerm = new Map<string, SnippetLine>();
	let inFence = false;
	let order = 0;
	for (const raw of page.text.split('\n')) {
		if (raw.startsWith('```')) {
			inFence = !inFence;
			continue;
		}
		const line = raw.trim();
		if (!line || line.startsWith('# ') || /^\|?[-| ]+\|?$/.test(line)) continue;
		const entry = { order, text: line, inFence };
		order++;
		for (const term of tokenize(line)) {
			if (!firstByTerm.has(term)) firstByTerm.set(term, entry);
		}
	}
	snippetIndex.set(page, firstByTerm);
	return firstByTerm;
}

/** The first body line that contains a query term, as plain one-line text. */
function snippet(page: Page, terms: ReadonlySet<string>): string {
	const firstByTerm = snippetIndex.get(page) ?? indexSnippetLines(page);
	let first: SnippetLine | undefined;
	for (const term of terms) {
		const line = firstByTerm.get(term);
		if (line && (!first || line.order < first.order)) first = line;
	}
	const best = first && (first.inFence ? first.text : first.text.replace(/^#+\s*|[*`]/g, ''));
	const text = stripControls(best ?? page.description)
		.replace(/\s+/g, ' ')
		.trim();
	return text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS - 3)}...` : text;
}
