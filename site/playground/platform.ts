// The Platform the Agent column runs on. A Platform is everything the kernel needs from its host
// beyond the language itself. This one has no network: `fetch` refuses, so the page cannot send a
// request even by mistake. The model is a scripted transport and never calls it.
import { type Platform, TauError } from "@yophon/tau-kernel";

export function offlinePlatform(): Platform {
	return {
		fetch: async (url) => {
			throw new TauError("unsupported", `The playground makes no network requests (${url})`);
		},
		createUtf8Decoder: () => {
			const decoder = new TextDecoder("utf-8");
			return {
				decode: (chunk) => decoder.decode(chunk, { stream: true }),
				flush: () => decoder.decode(),
			};
		},
		randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
		// The retry extension waits through this. It rejects when the run is cancelled meanwhile.
		sleep: (ms, signal) =>
			new Promise<void>((resolve, reject) => {
				const cancelled = (): void => {
					clearTimeout(timer);
					reject(new TauError("aborted", "Sleep aborted"));
				};
				const timer = setTimeout(() => {
					signal?.removeEventListener("abort", cancelled);
					resolve();
				}, ms);
				if (signal?.aborted) cancelled();
				else signal?.addEventListener("abort", cancelled, { once: true });
			}),
	};
}
