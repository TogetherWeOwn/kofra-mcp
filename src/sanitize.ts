// ANSI/VT escape sequences: CSI (ESC [ or 0x9b), OSC (ESC ] ... BEL or ST),
// DCS/SOS/PM/APC strings, and the remaining two-byte ESC sequences.
const ESCAPES =
	// eslint-disable-next-line no-control-regex -- matching control characters is this regex's job
	/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[^\u0007\u001b\u009c\n]*(?:\u0007|\u001b\\|\u009c|(?=\u001b)|$)|\u001b[ -~]?/gm;

const CONTROLS =
	// eslint-disable-next-line no-control-regex -- matching control characters is this regex's job
	/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

export function stripControls(text: string): string {
	return text.replace(/\r\n/g, '\n').replace(ESCAPES, '').replace(CONTROLS, '');
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function capUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const bytes = encoder.encode(text);
	if (bytes.length <= maxBytes) return { text, truncated: false };
	let end = maxBytes;
	// Step back over continuation bytes (10xxxxxx) to a character boundary.
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return { text: decoder.decode(bytes.subarray(0, end)), truncated: true };
}
