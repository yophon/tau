// 示例冒烟（P119）：examples/ 下带标准输出样本的示例逐个运行，要求退出码 0 且标准输出和样本逐字一致。
// 文档里的代码取自这些示例，示例跑不通或输出变了，文档就和代码对不上。
//
// 发现规则：
//   examples/<目录>/expected-output.txt     对应入口 examples/<目录>/main.ts
//   examples/<目录>/<名字>.expected.txt      对应入口 examples/<目录>/<名字>.ts（一个目录里的其他入口）
//
// 每个入口在清掉 TAU_* 环境变量的子进程里运行（示例此时用脚本化的模型，不发任何网络请求），
// 超时杀掉。比较前只把 CRLF 归一成 LF。
//
// 用法：
//   node scripts/smoke-examples.mjs                       全部
//   node scripts/smoke-examples.mjs embed loop            只跑这些目录
//   node scripts/smoke-examples.mjs embed/bare-agent      只跑一个入口
//   node scripts/smoke-examples.mjs --update [目标…]      用实际输出重写样本；点名的入口还没有样本时新建
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const examplesDir = join(root, "examples");
// 每个入口的时限；SMOKE_EXAMPLES_TIMEOUT_MS 可改（毫秒）。
const TIMEOUT_MS = Number(process.env.SMOKE_EXAMPLES_TIMEOUT_MS) || 60_000;
const MAIN_EXPECTED = "expected-output.txt";
const EXTRA_SUFFIX = ".expected.txt";

const args = process.argv.slice(2);
const update = args.includes("--update");
const targets = args.filter((arg) => !arg.startsWith("--")).map((arg) => arg.replaceAll("\\", "/").replace(/\/+$/, ""));
const unknownFlag = args.find((arg) => arg.startsWith("--") && arg !== "--update");
if (unknownFlag) {
	console.error(`smoke-examples: unknown option ${unknownFlag}`);
	process.exit(2);
}

/** @typedef {{ name: string, entry: string, expected: string }} Example  name 是 "<目录>" 或 "<目录>/<入口>" */

/** @returns {Example[]} */
function discover() {
	/** @type {Example[]} */
	const found = [];
	const dirs = readdirSync(examplesDir, { withFileTypes: true })
		.filter((item) => item.isDirectory())
		.map((item) => item.name)
		.sort();
	for (const dir of dirs) {
		const files = readdirSync(join(examplesDir, dir)).sort();
		if (files.includes(MAIN_EXPECTED)) {
			found.push({
				name: dir,
				entry: join(examplesDir, dir, "main.ts"),
				expected: join(examplesDir, dir, MAIN_EXPECTED),
			});
		}
		for (const file of files) {
			if (!file.endsWith(EXTRA_SUFFIX)) continue;
			const stem = file.slice(0, -EXTRA_SUFFIX.length);
			found.push({
				name: `${dir}/${stem}`,
				entry: join(examplesDir, dir, `${stem}.ts`),
				expected: join(examplesDir, dir, file),
			});
		}
	}
	return found;
}

/** 点名的目标对应的示例；--update 时点名的入口没有样本也算（用来新建样本）。 @returns {Example[]} */
function select() {
	const all = discover();
	if (targets.length === 0) return all;
	/** @type {Example[]} */
	const selected = [];
	for (const target of targets) {
		const matches = all.filter((example) => example.name === target || example.name.startsWith(`${target}/`));
		if (matches.length === 0 && update) {
			const [dir, stem] = target.split("/");
			const entry = join(examplesDir, dir, `${stem ?? "main"}.ts`);
			if (existsSync(entry)) {
				const expected = join(examplesDir, dir, stem ? `${stem}${EXTRA_SUFFIX}` : MAIN_EXPECTED);
				matches.push({ name: target, entry, expected });
			}
		}
		if (matches.length === 0) {
			console.error(`smoke-examples: no example matches "${target}"`);
			process.exit(2);
		}
		for (const match of matches) if (!selected.includes(match)) selected.push(match);
	}
	return selected;
}

/** 环境变量去掉 TAU_*：示例据此改用脚本化的模型。Windows 上变量名不分大小写。 */
function cleanEnv() {
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^TAU_/i.test(key)));
}

/**
 * @param {string} entry
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function run(entry) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", entry], {
			cwd: root,
			env: cleanEnv(),
			stdio: ["ignore", "pipe", "pipe"],
		});
		/** @type {Buffer[]} */
		const out = [];
		/** @type {Buffer[]} */
		const err = [];
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, TIMEOUT_MS);
		child.stdout.on("data", (chunk) => out.push(chunk));
		child.stderr.on("data", (chunk) => err.push(chunk));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({
				code,
				signal,
				stdout: Buffer.concat(out).toString("utf8"),
				stderr: Buffer.concat(err).toString("utf8"),
				timedOut,
			});
		});
	});
}

const normalize = (/** @type {string} */ text) => text.replaceAll("\r\n", "\n");

/**
 * 按行的差异：- 是样本里有而实际没有的行，+ 是实际多出的行，前后各留两行上下文。
 * @param {string} expected
 * @param {string} actual
 */
function diffLines(expected, actual) {
	const a = expected.split("\n");
	const b = actual.split("\n");
	// 最长公共子序列；示例输出只有几百行，平方复杂度足够。
	const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
		}
	}
	/** @type {{ mark: " " | "-" | "+", text: string }[]} */
	const rows = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			rows.push({ mark: " ", text: a[i] });
			i++;
			j++;
		} else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) {
			rows.push({ mark: "-", text: a[i++] });
		} else {
			rows.push({ mark: "+", text: b[j++] });
		}
	}
	const CONTEXT = 2;
	const keep = rows.map((_, index) =>
		rows.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some((row) => row.mark !== " "),
	);
	/** @type {string[]} */
	const lines = [];
	for (const [index, row] of rows.entries()) {
		if (!keep[index]) continue;
		if (index > 0 && !keep[index - 1]) lines.push("  ...");
		// JSON.stringify 让行尾空白和不可见字符看得出来。
		lines.push(`${row.mark} ${JSON.stringify(row.text)}`);
	}
	return lines.join("\n");
}

const indent = (/** @type {string} */ text) =>
	text
		.trimEnd()
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");

const examples = select();
if (examples.length === 0) {
	console.error("smoke-examples: no example with an expected output found under examples/");
	process.exit(1);
}

let failures = 0;
for (const example of examples) {
	/** @type {string[]} */
	const problems = [];
	if (!existsSync(example.entry)) {
		problems.push(`entry not found: ${example.entry}`);
	} else {
		const result = await run(example.entry);
		const actual = normalize(result.stdout);
		if (result.timedOut) problems.push(`timed out after ${TIMEOUT_MS / 1000} s and was killed`);
		else if (result.code !== 0) problems.push(`exit code ${result.code ?? `none (signal ${result.signal})`}`);
		if (problems.length === 0 && update) {
			writeFileSync(example.expected, actual);
		} else if (problems.length === 0) {
			const expected = normalize(readFileSync(example.expected, "utf8"));
			if (expected !== actual)
				problems.push(
					`stdout differs from the expected output (- expected, + actual):\n${indent(diffLines(expected, actual))}`,
				);
		}
		if (problems.length > 0 && result.stderr.trim()) problems.push(`stderr:\n${indent(result.stderr)}`);
		if (problems.length > 0 && result.code !== 0 && actual.trim()) problems.push(`stdout:\n${indent(actual)}`);
	}
	if (problems.length === 0) {
		console.log(`${update ? "updated" : "ok"}  ${example.name}`);
	} else {
		failures++;
		console.error(`FAIL  ${example.name}`);
		for (const problem of problems) console.error(`  ${problem}`);
	}
}

if (failures > 0) {
	console.error(`\nsmoke-examples: ${failures} of ${examples.length} failed`);
	if (!update) console.error("If the new output is the intended one: node scripts/smoke-examples.mjs --update");
	process.exit(1);
}
console.log(`smoke-examples: ${examples.length} ${update ? "updated" : "passed"}`);
