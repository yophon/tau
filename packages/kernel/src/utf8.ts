// Pure-ECMAScript incremental UTF-8 decoder for hosts without TextDecoder
// (WeChat mini-program iOS JSC, React Native Hermes, bare QuickJS). Adapters
// plug it into Platform.createUtf8Decoder; defaultPlatform() keeps preferring
// the global TextDecoder. tau-original: pi runs on Node and never needs this.
import type { Utf8Decoder } from "./platform.ts";

const REPLACEMENT = "�";

/** UTF-8 byte length of one code point. */
export function utf8CodePointLength(codePoint: number): number {
	return codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
}

/** UTF-8 byte length of a string (pure ES: no TextEncoder on bare engines). */
export function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (const char of text) bytes += utf8CodePointLength(char.codePointAt(0) ?? 0);
	return bytes;
}

/** The UTF-8 bytes of a string, as TextEncoder gives them (pure ES). */
export function encodeUtf8(text: string): Uint8Array {
	const bytes = new Uint8Array(utf8ByteLength(text));
	let at = 0;
	for (const char of text) {
		let code = char.codePointAt(0) ?? 0xfffd;
		// A lone surrogate (3 bytes in utf8ByteLength too) becomes U+FFFD, as TextEncoder does.
		if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
		if (code < 0x80) {
			bytes[at++] = code;
		} else if (code < 0x800) {
			bytes[at++] = 0xc0 | (code >> 6);
			bytes[at++] = 0x80 | (code & 0x3f);
		} else if (code < 0x10000) {
			bytes[at++] = 0xe0 | (code >> 12);
			bytes[at++] = 0x80 | ((code >> 6) & 0x3f);
			bytes[at++] = 0x80 | (code & 0x3f);
		} else {
			bytes[at++] = 0xf0 | (code >> 18);
			bytes[at++] = 0x80 | ((code >> 12) & 0x3f);
			bytes[at++] = 0x80 | ((code >> 6) & 0x3f);
			bytes[at++] = 0x80 | (code & 0x3f);
		}
	}
	return bytes;
}

// Minimum code point for each sequence length; anything below is overlong.
const MIN_CODE_POINT = [0, 0, 0x80, 0x800, 0x10000];

/**
 * Create an incremental UTF-8 decoder: multi-byte characters split across
 * chunks are held until complete; invalid sequences decode to U+FFFD without
 * derailing the rest of the stream; flush() reports a trailing partial
 * character as U+FFFD (mirroring TextDecoder's non-fatal mode).
 */
export function createIncrementalUtf8Decoder(): Utf8Decoder {
	let pending: number[] = [];

	const drain = (final: boolean): string => {
		let out = "";
		let i = 0;
		while (i < pending.length) {
			const lead = pending[i];
			if (lead < 0x80) {
				out += String.fromCharCode(lead);
				i += 1;
				continue;
			}
			const length = lead >> 5 === 0b110 ? 2 : lead >> 4 === 0b1110 ? 3 : lead >> 3 === 0b11110 ? 4 : 0;
			if (length === 0) {
				// Stray continuation byte or invalid lead (0xF8–0xFF).
				out += REPLACEMENT;
				i += 1;
				continue;
			}
			if (i + length > pending.length) {
				// Partial sequence: hold it only while every byte seen so far still
				// continues it; a non-continuation byte resyncs immediately (as
				// TextDecoder does) instead of stalling until more data arrives.
				let plausible = true;
				for (let j = i + 1; j < pending.length; j++) {
					if (pending[j] >> 6 !== 0b10) {
						plausible = false;
						break;
					}
				}
				if (plausible) {
					if (!final) break;
					out += REPLACEMENT;
					i = pending.length;
					break;
				}
				out += REPLACEMENT;
				i += 1;
				continue;
			}
			let codePoint = lead & (0xff >> (length + 1));
			let valid = true;
			for (let j = 1; j < length; j++) {
				const byte = pending[i + j];
				if (byte >> 6 !== 0b10) {
					valid = false;
					break;
				}
				codePoint = (codePoint << 6) | (byte & 0x3f);
			}
			if (!valid) {
				// Resync at the byte after the bad lead so the offender is re-examined.
				out += REPLACEMENT;
				i += 1;
				continue;
			}
			if (codePoint < MIN_CODE_POINT[length] || (codePoint >= 0xd800 && codePoint <= 0xdfff) || codePoint > 0x10ffff) {
				out += REPLACEMENT;
				i += length;
				continue;
			}
			out += String.fromCodePoint(codePoint);
			i += length;
		}
		pending = pending.slice(i);
		return out;
	};

	return {
		decode(chunk) {
			for (const byte of chunk) pending.push(byte);
			return drain(false);
		},
		flush() {
			const out = drain(true);
			pending = [];
			return out;
		},
	};
}
