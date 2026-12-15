// The notes the assistant manages, and the three tools the model reaches them through.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { errorResult, type Tool, textResult } from "@yophon/tau-kernel";
// `risk` on a tool is declared by the permissions package: it extends the kernel's Tool type, so
// the field only type-checks in a program that imports the package somewhere.
import type {} from "@yophon/tau-permissions";

export interface Note {
	id: string;
	text: string;
}

const SEED: Note[] = [
	{ id: "n1", text: "Buy milk and eggs" },
	{ id: "n2", text: "Dentist on Friday at 10:00" },
	{ id: "n3", text: "Renew the passport" },
	{ id: "n4", text: "Oat milk for the office" },
];

/** The notes: one JSON file, seeded on first use. */
export class NoteStore {
	private readonly file: string;

	constructor(file: string) {
		this.file = file;
		if (!existsSync(file)) this.save(SEED);
	}

	all(): Note[] {
		return JSON.parse(readFileSync(this.file, "utf8")) as Note[];
	}

	/** Returns false when there is no such note. */
	delete(id: string): boolean {
		const notes = this.all();
		if (!notes.some((note) => note.id === id)) return false;
		this.save(notes.filter((note) => note.id !== id));
		return true;
	}

	private save(notes: Note[]): void {
		writeFileSync(this.file, JSON.stringify(notes, null, 2));
	}
}

const format = (notes: Note[]): string => notes.map((note) => `${note.id}: ${note.text}`).join("\n");

/** Stands in for slow work (a network call, a large file) so progress and cancellation have something to show. */
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createNoteTools(store: NoteStore): Tool[] {
	// #region tool-basic
	const listNotes: Tool = {
		name: "list_notes",
		description: "List every note with its id.",
		// `parameters` is a JSON Schema object. A tool without arguments still declares an empty one.
		parameters: { type: "object", properties: {} },
		// Read-only, so "low": the default policy runs low-risk calls without asking.
		risk: "low",
		async execute() {
			const notes = store.all();
			// textResult() builds the result the model reads.
			return textResult(notes.length > 0 ? format(notes) : "There are no notes.");
		},
	};
	// #endregion

	// #region tool-risk
	const deleteNote: Tool = {
		name: "delete_note",
		description: "Delete one note by its id.",
		parameters: {
			type: "object",
			properties: { id: { type: "string", description: "The note id, e.g. n2" } },
			required: ["id"],
		},
		// Destructive, so "high": in the default (supervised) mode the user is asked before it runs.
		// A tool that declares no risk counts as "medium", which is also asked about.
		risk: "high",
		async execute(args) {
			// The arguments were already checked against `parameters`, so `id` is a string here.
			const id = String(args.id);
			// errorResult() reports a failure without throwing: the model reads the text and can try again.
			if (!store.delete(id)) return errorResult(`There is no note with id ${id}.`);
			return textResult(`Deleted ${id}.`);
		},
	};
	// #endregion

	// #region tool-progress
	const searchNotes: Tool = {
		name: "search_notes",
		description: "Find the notes whose text contains a word.",
		parameters: {
			type: "object",
			properties: { query: { type: "string", description: "Word to look for, case-insensitive" } },
			required: ["query"],
		},
		risk: "low",
		// The second argument fires when the run is cancelled; the third reports progress to the host.
		async execute(args, signal, onUpdate) {
			const query = String(args.query).toLowerCase();
			const notes = store.all();
			const matches: Note[] = [];
			for (const [index, note] of notes.entries()) {
				await pause(10);
				// Check the signal wherever the work can stop. What the tool returns is still recorded as
				// its result, so say that it was cancelled.
				if (signal?.aborted) return errorResult(`Search cancelled after ${index} of ${notes.length} notes.`);
				if (note.text.toLowerCase().includes(query)) matches.push(note);
				// The host receives this as a tool_update event. It is display only: the model never sees it.
				onUpdate?.(`searched ${index + 1} of ${notes.length} notes`);
			}
			if (matches.length === 0) return textResult(`No note mentions "${query}".`);
			// The optional second argument is `details`: structured data kept with the result for logs
			// and UIs, not sent to the model.
			return textResult(format(matches), { matches: matches.map((note) => note.id) });
		},
	};
	// #endregion

	return [listNotes, searchNotes, deleteNote];
}
