// herdr-blocked.ts 단위 시험: UI 확인/선택/입력 창이 뜰 때 herdr 에게 blocked 를 알린다
// 사용법: node tests/test_herdr_blocked.mjs
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "../runtime/node_modules/jiti/lib/jiti.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const ext = await jiti.import(join(ROOT, "..", "profiles", "common", "agent-template", "extensions", "herdr-blocked.ts"));

function fakePi() {
	const handlers = {};
	const emitted = [];
	const pi = {
		on: (e, f) => {
			handlers[e] = handlers[e] || [];
			handlers[e].push(f);
		},
		events: {
			emit: (e, d) => {
				emitted.push([e, d]);
			},
		},
	};
	const emit = async (e, ev, ctx) => {
		for (const f of handlers[e] || []) await f(ev, ctx);
	};
	return { pi, emitted, emit };
}

let fails = 0;
const check = (name, cond, detail = "") => {
	console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : ` -> ${JSON.stringify(detail)}`.slice(0, 700)));
	if (!cond) fails++;
};

{
	const { pi, emitted, emit } = fakePi();
	ext.default(pi);
	await emit("ui_prompt_start", { title: "삭제할까요?" }, {});
	await emit("ui_prompt_end", {}, {});
	check("start/end: active true -> false",
		emitted.length === 2 && emitted[0][1].active === true && emitted[0][1].label === "삭제할까요?" && emitted[1][1].active === false,
		emitted);
}

{
	const { pi, emitted, emit } = fakePi();
	ext.default(pi);
	await emit("ui_prompt_start", { title: "첫째" }, {});
	await emit("ui_prompt_start", { title: "둘째" }, {});
	await emit("ui_prompt_end", {}, {});
	const active = emitted.filter((e) => e[1].active === true);
	check("중첩 start: active 는 한 번만", active.length === 1 && active[0][1].label === "첫째", emitted);
}

{
	const { pi, emitted, emit } = fakePi();
	ext.default(pi);
	await emit("ui_prompt_end", {}, {});
	check("end 단독: 무발신", emitted.length === 0, emitted);
}

{
	const { pi, emitted, emit } = fakePi();
	ext.default(pi);
	await emit("ui_prompt_start", { title: "X" }, {});
	await emit("session_shutdown", {}, {});
	check("session_shutdown: active 면 한 번 정리",
		emitted.length === 2 && emitted[0][1].active === true && emitted[1][1].active === false, emitted);
}

process.exit(fails ? 1 : 0);
