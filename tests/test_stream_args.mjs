// compat/stream-args-hooks.mjs (스트리밍 도구 인자 재파싱 줄이기) 시험
// 사용법: node tests/test_stream_args.mjs
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AFTER, BEFORE, load, transform } from "../compat/stream-args-hooks.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHUNKS = join(ROOT, "runtime", "dist", "bundle", "chunks");
let fails = 0;
const check = (name, cond, detail = "") => {
	console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : "  -> " + JSON.stringify(detail).slice(0, 300)));
	if (!cond) fails++;
};

// 1) 지금 번들에 바꿀 원문이 정확히 1곳 (pi 를 올리면 여기서 알려 줌)
const names = readdirSync(CHUNKS).filter((n) => /^openai-completions-[^/]+\.js$/.test(n));
check("openai-completions 청크가 하나", names.length === 1, names);
const file = join(CHUNKS, names[0]);
const original = readFileSync(file, "utf8");
check("바꿀 원문이 정확히 1곳", original.split(BEFORE).length === 2, original.split(BEFORE).length - 1);
const out = transform(original);
check("변환됨", typeof out === "string" && out.includes("__piStreamArgsAt"));
check("두 번 바꾸지 않음", transform(out) === null);
check("원문이 없으면 그대로(null)", transform("export const x = 1;") === null);
check("최종 파싱(toolcall_end 직전)은 그대로", out.includes("}else block.arguments=parseStreamingJson(block.partialArgs);delete block.partialArgs"));

// 2) 변환 결과 문법 (ESM 으로 검사)
const dir = mkdtempSync(join(tmpdir(), "pi-stream-args-"));
try {
	const tmp = join(dir, "chunk.mjs");
	writeFileSync(tmp, out);
	const r = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8" });
	check("변환 결과 문법이 맞음", r.status === 0, r.stderr || r.stdout);
} finally {
	rmSync(dir, { recursive: true, force: true });
}

// 3) load 훅: 대상 청크만 (Windows 경로도 file URL 로)
const next = async () => ({ format: "module", source: original, shortCircuit: true });
const hit = await load(pathToFileURL(file).href, {}, next);
check("load: 대상 청크는 바꿈", hit.source !== original && hit.source.includes("__piStreamArgsAt"));
const miss = await load(pathToFileURL(join(CHUNKS, "chunk-other.js")).href, {}, next);
check("load: 다른 청크는 그대로", miss.source === original);

// 4) 바뀐 식의 동작: 첫 조각은 바로, 그 뒤 200ms 안에는 파싱 안 함, 메시지 객체에 새 속성을 붙이지 않음
{
	let now = 1000;
	const realNow = Date.now;
	Date.now = () => now;
	try {
		const at = new WeakMap();
		let parses = 0;
		const parse = (s) => (parses++, { len: s.length });
		const step = new Function("block", "toolCall", "parseStreamingJson", "__piStreamArgsAt", `${AFTER};`);
		const block = { type: "toolCall", partialArgs: "" };
		const delta = (s) => step(block, { function: { arguments: s } }, parse, at);
		delta("{\"pa");
		check("첫 조각은 바로 파싱", parses === 1 && block.arguments?.len === 4, { parses, args: block.arguments });
		for (let i = 0; i < 50; i++) { now += 3; delta("abcd"); }
		check("200ms 안의 조각은 파싱 안 함", parses === 1, parses);
		check("그 사이 미리보기는 앞 값 그대로", block.arguments.len === 4);
		check("조각은 모두 이어 붙음", block.partialArgs.length === 4 + 50 * 4);
		now += 60;
		delta("xy");
		check("200ms 가 지나면 다시 파싱", parses === 2 && block.arguments.len === block.partialArgs.length, parses);
		check("메시지 객체에 새 속성 없음", Object.keys(block).sort().join(",") === "arguments,partialArgs,type", Object.keys(block));
	} finally {
		Date.now = realNow;
	}
}

process.exit(fails ? 1 : 0);
