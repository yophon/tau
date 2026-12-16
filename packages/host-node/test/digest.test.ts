import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { digestDirectory } from "../src/digest.ts";

const dir = mkdtempSync(join(tmpdir(), "tau-digest-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("digestDirectory: stable across calls, sensitive to content, blind to noise", async () => {
	writeFileSync(join(dir, "ext.ts"), "export default () => {};\n");
	mkdirSync(join(dir, "lib"));
	writeFileSync(join(dir, "lib", "util.ts"), "export const x = 1;\n");

	const first = await digestDirectory(dir);
	const again = await digestDirectory(dir);
	assert.ok(first);
	assert.equal(first, again);

	// Dotfiles and node_modules do not participate.
	writeFileSync(join(dir, ".DS_Store"), "junk");
	mkdirSync(join(dir, "node_modules"));
	writeFileSync(join(dir, "node_modules", "dep.js"), "module.exports = 1;");
	assert.equal(await digestDirectory(dir), first);

	// Content changes do.
	writeFileSync(join(dir, "lib", "util.ts"), "export const x = 2;\n");
	const changed = await digestDirectory(dir);
	assert.notEqual(changed, first);

	// New files do too.
	writeFileSync(join(dir, "extra.ts"), "export {};\n");
	assert.notEqual(await digestDirectory(dir), changed);
});

test("digestDirectory: missing directory is undefined, empty directory is a digest", async () => {
	assert.equal(await digestDirectory(join(dir, "does-not-exist")), undefined);
	const empty = mkdtempSync(join(tmpdir(), "tau-digest-empty-"));
	try {
		assert.ok(await digestDirectory(empty));
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});

/** Make a link, or return false where the OS refuses (Windows without Developer Mode or admin rights). */
function tryLink(target: string, path: string, kind: "file" | "dir"): boolean {
	try {
		symlinkSync(target, path, kind === "dir" && process.platform === "win32" ? "junction" : kind);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
		throw error;
	}
}

// P121: the digest follows links the way the extension loader does.
test("digestDirectory: a linked file counts by its target's bytes, wherever the target lives", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "tau-digest-link-"));
	try {
		const extensions = join(root, "extensions");
		const outside = join(root, "outside");
		mkdirSync(extensions);
		mkdirSync(outside);
		writeFileSync(join(outside, "real.ts"), "export default () => {};\n");
		if (!tryLink(join(outside, "real.ts"), join(extensions, "linked.ts"), "file")) {
			t.skip("this system does not allow creating file symlinks (Windows without Developer Mode)");
			return;
		}
		const before = await digestDirectory(extensions);
		writeFileSync(join(outside, "real.ts"), "export default () => {}; \n");
		assert.notEqual(await digestDirectory(extensions), before, "one byte in the link's target changes the digest");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("digestDirectory: linked directories are walked, cycles end, dangling links count as missing", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "tau-digest-dirlink-"));
	try {
		const extensions = join(root, "extensions");
		const shared = join(root, "shared");
		mkdirSync(extensions);
		mkdirSync(shared);
		writeFileSync(join(extensions, "ext.ts"), "export default () => {};\n");
		writeFileSync(join(shared, "util.ts"), "export const x = 1;\n");
		assert.ok(tryLink(shared, join(extensions, "lib"), "dir"), "directory links (junctions on Windows) need no rights");
		const first = await digestDirectory(extensions);
		writeFileSync(join(shared, "util.ts"), "export const x = 2;\n");
		const second = await digestDirectory(extensions);
		assert.notEqual(second, first, "a file inside a linked directory counts");

		// A link back to an ancestor does not loop forever, and does count.
		assert.ok(tryLink(extensions, join(shared, "back"), "dir"));
		const withCycle = await digestDirectory(extensions);
		assert.ok(withCycle);
		assert.notEqual(withCycle, second);

		if (!tryLink(join(root, "gone.ts"), join(extensions, "dangling.ts"), "file")) {
			t.skip("this system does not allow creating file symlinks (Windows without Developer Mode)");
			return;
		}
		const dangling = await digestDirectory(extensions);
		assert.notEqual(dangling, withCycle, "a dangling link counts by its path");
		writeFileSync(join(root, "gone.ts"), "");
		assert.notEqual(await digestDirectory(extensions), dangling, "missing differs from empty");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
