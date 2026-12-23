// P127: what surrounds a simulated agent — the network with the model behind it, the disk, and the
// process that can vanish at any moment. Faults follow the seed; everything that happens is traced.
import {
	FileError,
	type FileSystem,
	type Platform,
	type PlatformFetch,
	type PlatformRequestInit,
	type PlatformResponse,
	type TauAbortSignal,
} from "@yophon/tau-kernel";
import type { VirtualClock } from "./clock.ts";
import type { ModelReply, Protocol } from "./protocols.ts";
import type { Random } from "./random.ts";

/** How often each fault happens, 0 to 1. */
export interface Faults {
	/** The connection fails. */
	connect: number;
	/** 429, with or without Retry-After. */
	limited: number;
	/** 500, 502, 503 or 529. */
	server: number;
	/** The response headers never come. */
	silent: number;
	/** An error status whose body never ends. */
	errorBody: number;
	/** 200 with nothing in the body. */
	empty: number;
	/** The body ends, breaks or goes quiet at some byte. */
	cut: number;
	/** The provider reports an error inside the stream. */
	streamError: number;
	/** A disk write fails, having written some of its text or none. */
	disk: number;
}

export const NO_FAULTS: Faults = {
	connect: 0,
	limited: 0,
	server: 0,
	silent: 0,
	errorBody: 0,
	empty: 0,
	cut: 0,
	streamError: 0,
	disk: 0,
};

/** The message of every injected disk failure: the only write error a run may end with. */
export const DISK_FAILURE = "simulated disk failure";

export class Trace {
	readonly lines: string[] = [];
	private readonly clock: VirtualClock;
	private readonly start: number;

	constructor(clock: VirtualClock) {
		this.clock = clock;
		this.start = clock.now;
	}

	add(line: string): void {
		this.lines.push(`${String(this.clock.now - this.start).padStart(8)}  ${line}`);
	}
}

/** One run of the program. When it dies nothing it started comes back to it. */
export class Process {
	alive = true;
	/** Settles when the process dies. */
	readonly died: Promise<"died">;
	private announce: () => void = () => {};
	private readonly clock: VirtualClock;
	/** Writes on their way to the disk: a crash lands some of each. */
	readonly writes = new Set<{ land: () => void }>();

	constructor(clock: VirtualClock) {
		this.clock = clock;
		this.died = new Promise((resolve) => {
			this.announce = () => resolve("died");
		});
	}

	kill(): void {
		if (!this.alive) return;
		this.alive = false;
		this.clock.drop(this);
		for (const write of this.writes) write.land();
		this.writes.clear();
		this.announce();
	}

	/** Come back after `ms` of virtual time. */
	wait(ms: number, what: string): Promise<void> {
		return new Promise((resolve) => this.clock.after(this, ms, what, resolve));
	}
}

/** The disk outlives the processes. */
export class Disk {
	readonly files = new Map<string, string>();
	/** Writes that failed so far. */
	failures = 0;
	private readonly random: Random;
	private readonly trace: Trace;

	constructor(random: Random, trace: Trace) {
		this.random = random;
		this.trace = trace;
	}

	/** Reads what is there, without delays or faults: how the checks look at the files. */
	view(): FileSystem {
		return this.fileSystem();
	}

	/** The disk as `process` uses it. */
	mount(process: Process, faults: Faults): FileSystem {
		return this.fileSystem(process, faults);
	}

	private fileSystem(process?: Process, faults?: Faults): FileSystem {
		const { files, random, trace } = this;
		const read = (path: string): string => {
			const text = files.get(path);
			if (text === undefined) throw new FileError("not_found", `No such file: ${path}`, path);
			return text;
		};
		const write = async (path: string, text: string, append: boolean): Promise<void> => {
			const put = (landed: string): void => {
				files.set(path, (append ? (files.get(path) ?? "") : "") + landed);
			};
			if (!process || !faults) return put(text);
			const part = (): string => text.slice(0, random.int(0, text.length));
			const land = (): void => {
				const landed = part();
				put(landed);
				trace.add(`disk: the crash cut a write after ${landed.length} of ${text.length}`);
			};
			const fails = random.chance(faults.disk);
			if (random.chance(0.5)) {
				const pending = { land };
				process.writes.add(pending);
				await process.wait(random.int(0, 3), "disk write");
				process.writes.delete(pending);
			}
			if (fails) {
				// Never the whole line: a write that reports a failure and still lands is another matter.
				const landed = random.chance(0.5) ? text.slice(0, random.int(0, text.length - 2)) : "";
				this.failures++;
				if (landed !== "") put(landed);
				trace.add(`disk: write failed after ${landed.length} of ${text.length}`);
				throw new FileError("unknown", DISK_FAILURE, path);
			}
			put(text);
		};
		const pause = async (): Promise<void> => {
			if (process && random.chance(0.3)) await process.wait(random.int(0, 3), "disk read");
		};
		return {
			cwd: "/sim",
			readTextFile: async (path) => {
				await pause();
				return read(path);
			},
			writeTextFile: (path, content) => write(path, content, false),
			appendFile: (path, content) => write(path, content, true),
			listDir: async (path) => {
				await pause();
				return [...files.keys()]
					.filter((file) => file.startsWith(`${path}/`))
					.map((file) => ({
						name: file.slice(path.length + 1),
						path: file,
						kind: "file" as const,
						size: read(file).length,
						mtimeMs: 0,
					}));
			},
			stat: async (path) => ({ name: path, path, kind: "file", size: read(path).length, mtimeMs: 0 }),
			remove: async (path) => {
				files.delete(path);
			},
		};
	}
}

export interface SentReply {
	reply: ModelReply;
	/** The model that was asked. */
	model: string;
	/** The client has been handed every byte that says something. */
	whole: boolean;
}

export interface ModelRequest {
	process: Process;
	at: number;
	kind: "turn" | "summary";
	model: string;
	body: Record<string, unknown>;
	/** How it went, from the server's side; "pending" while it streams. */
	outcome: "pending" | "answered" | "failed" | "overflow";
	/** A failure a client is not expected to repeat: it was told to wait too long. */
	final?: boolean;
	sent?: SentReply;
}

/** What the model answers a request with. */
export type Brain = (request: ModelRequest) => ModelReply;

interface Body {
	process: Process;
	/** Read to its end, broken, or cancelled: nothing holds the connection any more. */
	closed: boolean;
	what: string;
}

export class Network {
	readonly requests: ModelRequest[] = [];
	readonly replies = new Map<string, SentReply>();
	readonly problems: string[] = [];
	private readonly bodies: Body[] = [];
	private readonly clock: VirtualClock;
	private readonly random: Random;
	private readonly trace: Trace;
	private readonly protocol: Protocol;
	private readonly brain: Brain;
	/** The longest request body the endpoint takes. */
	private readonly limit: number;

	constructor(options: {
		clock: VirtualClock;
		random: Random;
		trace: Trace;
		protocol: Protocol;
		brain: Brain;
		limit: number;
	}) {
		this.clock = options.clock;
		this.random = options.random;
		this.trace = options.trace;
		this.protocol = options.protocol;
		this.brain = options.brain;
		this.limit = options.limit;
	}

	/** Connections `process` left open. */
	open(process: Process): string[] {
		return this.bodies.filter((body) => body.process === process && !body.closed).map((body) => body.what);
	}

	platform(process: Process, faults: Faults): Platform {
		const { clock, random } = this;
		return {
			fetch: this.fetch(process, faults),
			createUtf8Decoder: () => {
				const decoder = new TextDecoder();
				return { decode: (chunk) => decoder.decode(chunk, { stream: true }), flush: () => decoder.decode() };
			},
			randomBytes: (length) => random.bytes(length),
			sleep: (ms, signal) => clock.sleep(process, ms, signal),
		};
	}

	private fetch(process: Process, faults: Faults): PlatformFetch {
		return async (url, init) => {
			const signal = init?.signal;
			if (signal?.aborted) throw new Error("This operation was aborted");
			const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
			const request: ModelRequest = {
				process,
				at: this.clock.now,
				// The agent always declares its tools; a summary has none.
				kind: body.tools ? "turn" : "summary",
				// Gemini has the model in the address.
				model: String(body.model ?? /models\/([^:]+):/.exec(url)?.[1]),
				body,
				outcome: "pending",
			};
			this.requests.push(request);
			const name = `request ${this.requests.length}`;
			this.trace.add(`${name}: ${request.kind}, ${init?.body?.length ?? 0} characters`);
			for (const problem of this.protocol.problems(body)) this.problems.push(`${name}: ${problem}`);
			return this.answer(process, faults, request, name, init, signal);
		};
	}

	private async answer(
		process: Process,
		faults: Faults,
		request: ModelRequest,
		name: string,
		init: PlatformRequestInit | undefined,
		signal: TauAbortSignal | undefined,
	): Promise<PlatformResponse> {
		const { random } = this;
		const connection: Body = { process, closed: false, what: name };
		this.bodies.push(connection);
		const fail = (how: string): void => {
			request.outcome = "failed";
			this.trace.add(`${name}: ${how}`);
		};
		const interrupted = (): Error => {
			connection.closed = true;
			if (request.outcome === "pending") fail("cancelled by the client");
			return new Error("This operation was aborted");
		};
		await abortable(process, random.int(1, 400), "response headers", signal, interrupted);
		if (random.chance(faults.connect)) {
			connection.closed = true;
			fail("connection failed");
			throw new Error("fetch failed: ECONNRESET");
		}
		if (random.chance(faults.silent)) {
			fail("no response headers");
			return forever(signal, interrupted);
		}
		if ((init?.body?.length ?? 0) > this.limit) {
			request.outcome = "overflow";
			this.trace.add(`${name}: 400, prompt too long`);
			return this.status(400, "prompt is too long: 250000 tokens > 200000 maximum", {}, connection, false, signal);
		}
		if (random.chance(faults.limited)) {
			const wait = random.pick([undefined, "2", "7", "90"]);
			request.final = wait === "90";
			fail(`429, retry-after ${wait ?? "absent"}`);
			const hangs = random.chance(faults.errorBody);
			return this.status(429, "rate limit exceeded", wait ? { "retry-after": wait } : {}, connection, hangs, signal);
		}
		if (random.chance(faults.server)) {
			const status = random.pick([500, 502, 503, 529]);
			const hangs = random.chance(faults.errorBody);
			fail(`${status}${hangs ? ", its body never ends" : ""}`);
			return this.status(status, "overloaded", {}, connection, hangs, signal);
		}
		return this.stream(process, faults, request, name, connection, signal, fail);
	}

	private status(
		status: number,
		message: string,
		headers: Record<string, string>,
		connection: Body,
		hangs: boolean,
		signal: TauAbortSignal | undefined,
	): PlatformResponse {
		const closed = (): Error => {
			connection.closed = true;
			return new Error("This operation was aborted");
		};
		return {
			ok: false,
			status,
			headers: { get: (header) => headers[header.toLowerCase()] ?? null },
			text: async () => {
				if (hangs) return forever(signal, closed);
				connection.closed = true;
				return JSON.stringify({ error: { message } });
			},
			body: {
				getReader: () => ({
					read: () => forever(signal, closed),
					cancel: () => {
						connection.closed = true;
					},
				}),
			},
		};
	}

	private stream(
		process: Process,
		faults: Faults,
		request: ModelRequest,
		name: string,
		connection: Body,
		signal: TauAbortSignal | undefined,
		fail: (how: string) => void,
	): PlatformResponse {
		const { random, trace } = this;
		const reply = this.brain(request);
		const sent: SentReply = { reply, model: request.model, whole: false };
		request.sent = sent;
		this.replies.set(reply.id, sent);
		const { frames, complete } = this.protocol.frames(reply);
		const encoder = new TextEncoder();
		let bytes = encoder.encode(frames.join(""));
		const said = frames.slice(0, complete).join("");
		const [wholeAt, closedAt] = [encoder.encode(said.trimEnd()).length, encoder.encode(said).length];
		let ending: "end" | "break" | "quiet" = "end";
		if (random.chance(faults.empty)) {
			bytes = new Uint8Array(0);
			fail("200 with an empty body");
		} else if (random.chance(faults.streamError)) {
			const at = random.int(0, complete - 1);
			bytes = encoder.encode(frames.slice(0, at).join("") + this.protocol.errorFrame("Overloaded"));
			fail(`an error after ${at} of ${frames.length} frames`);
		} else if (random.chance(faults.cut)) {
			const at = random.int(0, bytes.length - 1);
			ending = random.pick(["end", "break", "quiet"] as const);
			trace.add(`${name}: ${reply.id} will ${ending} at byte ${at} of ${bytes.length}`);
			bytes = bytes.slice(0, at);
			// The blank line after the last event tells that the event is whole; so does the end of the body.
			if (at < wholeAt || (ending !== "end" && at < closedAt)) request.outcome = "failed";
		}
		if (request.outcome === "pending") {
			trace.add(`${name}: ${reply.id}, ${reply.text.length} pieces, ${reply.calls.length} calls`);
		}
		const step = random.pick([1, 7, 40, 400]);
		let offset = 0;
		let cancelled = false;
		const interrupted = (): Error => {
			connection.closed = true;
			if (request.outcome === "pending") fail("cancelled by the client");
			return new Error("This operation was aborted");
		};
		return {
			ok: true,
			status: 200,
			headers: { get: () => null },
			text: async () => new TextDecoder().decode(bytes),
			body: {
				getReader: () => ({
					read: async () => {
						if (cancelled) return { done: true };
						if (signal?.aborted) throw interrupted();
						if (random.chance(0.05)) {
							await abortable(process, random.int(1, 900), "response body", signal, interrupted);
							if (cancelled) return { done: true };
						}
						if (offset < bytes.length) {
							const value = bytes.slice(offset, offset + random.int(1, step));
							offset += value.length;
							if (offset >= wholeAt && request.outcome === "pending") {
								sent.whole = true;
								request.outcome = "answered";
							}
							return { done: false, value };
						}
						if (ending === "quiet") return forever(signal, interrupted);
						connection.closed = true;
						if (ending === "break") throw new Error("terminated: other side closed");
						return { done: true };
					},
					cancel: async () => {
						cancelled = true;
						connection.closed = true;
					},
				}),
			},
		};
	}
}

/** Wait, unless the client cancels first. */
function abortable(
	process: Process,
	ms: number,
	what: string,
	signal: TauAbortSignal | undefined,
	interrupted: () => Error,
): Promise<void> {
	return new Promise((resolve, reject) => {
		let done = false;
		const stop = (): void => {
			if (done) return;
			done = true;
			reject(interrupted());
		};
		void process.wait(ms, what).then(() => {
			if (done) return;
			done = true;
			signal?.removeEventListener("abort", stop);
			resolve();
		});
		signal?.addEventListener("abort", stop, { once: true });
	});
}

/** Never comes, unless the client cancels. */
function forever(signal: TauAbortSignal | undefined, interrupted: () => Error): Promise<never> {
	return new Promise((_resolve, reject) => {
		const stop = (): void => reject(interrupted());
		if (signal?.aborted) stop();
		else signal?.addEventListener("abort", stop, { once: true });
	});
}
