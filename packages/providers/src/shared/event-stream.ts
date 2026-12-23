// One streaming request, as every protocol here makes it (P127: each had its own copy of this): send
// it, wait for the headers and for each piece of the body under the stall clock, turn a refusal into
// an HttpError, and hand out the server-sent events. Whatever way it ends — finished, failed, timed
// out, or the caller stopped reading — the connection is let go.
import {
	AbortHandle,
	describeError,
	type Platform,
	type PlatformResponse,
	type SseEvent,
	SseParser,
	type TauAbortSignal,
	TauError,
	throwIfAborted,
} from "@yophon/tau-kernel";
import { httpFailure } from "./failure.ts";
import { withStallTimeout } from "./stall.ts";
import { responseHeaders } from "./wire.ts";

export interface EventStreamRequest {
	url: string;
	headers: Record<string, string>;
	payload: unknown;
	signal?: TauAbortSignal;
	stallTimeoutMs?: number;
	onResponse?: (response: { status: number; headers: Record<string, string> }) => Promise<void> | void;
}

/** Whether an event's data is whole. */
function isWhole(event: SseEvent): boolean {
	if (event.data === "[DONE]") return true;
	try {
		JSON.parse(event.data);
		return true;
	} catch {
		return false;
	}
}

/**
 * The events of each piece of the body, as it arrives; a piece may complete none. The last ones may
 * come without the blank line that ends an event (some endpoints leave it out), but one the
 * connection cut in the middle is dropped: the stream then lacks its ending, which the protocol
 * reports as such, and that can be tried again.
 */
export async function* requestEvents(platform: Platform, request: EventStreamRequest): AsyncGenerator<SseEvent[]> {
	const { signal, stallTimeoutMs } = request;
	const stopped = (): void => throwIfAborted(signal, "Request aborted");
	// The request's own signal: the caller's, and what lets go of a request that timed out.
	const connection = new AbortHandle();
	connection.follow(signal);
	let reader: ReturnType<NonNullable<PlatformResponse["body"]>["getReader"]> | undefined;
	let finished = false;
	try {
		let response: PlatformResponse;
		try {
			response = await withStallTimeout(
				platform.fetch(request.url, {
					method: "POST",
					headers: request.headers,
					body: JSON.stringify(request.payload),
					signal: connection.signal,
				}),
				platform,
				stallTimeoutMs,
				"Waiting for response headers",
			);
		} catch (cause) {
			// An aborted fetch surfaces as the platform's own abort rejection; report it as ours.
			stopped();
			if (cause instanceof TauError && cause.code === "timeout") throw cause;
			throw new TauError("network_error", `Network request failed: ${describeError(cause)}`, cause);
		}
		await request.onResponse?.({ status: response.status, headers: responseHeaders(response) });
		if (!response.ok) {
			let text = "";
			try {
				text = await withStallTimeout(response.text(), platform, stallTimeoutMs, "The error response");
				finished = true;
			} catch {
				// The status says enough when the text of the refusal does not arrive.
				stopped();
			}
			throw await httpFailure(response, text);
		}
		if (!response.body) throw new TauError("stream_error", "Response has no body stream");
		reader = response.body.getReader();
		const decoder = platform.createUtf8Decoder();
		const parser = new SseParser();
		while (true) {
			stopped();
			let piece: { done: boolean; value?: Uint8Array };
			try {
				piece = await withStallTimeout(reader.read(), platform, stallTimeoutMs, "Response stream");
			} catch (cause) {
				stopped();
				if (cause instanceof TauError && cause.code === "timeout") throw cause;
				throw new TauError("stream_error", `Stream read failed: ${describeError(cause)}`, cause);
			}
			if (piece.done) break;
			if (piece.value) yield parser.push(decoder.decode(piece.value));
		}
		finished = true;
		yield [...parser.push(decoder.flush()), ...parser.flush()].filter(isWhole);
		stopped();
	} finally {
		connection.unfollow();
		try {
			await reader?.cancel();
		} catch {
			// The stream is already finished or errored; nothing to cancel.
		}
		if (!finished && !reader) connection.abort(new TauError("aborted", "Request given up"));
	}
}
