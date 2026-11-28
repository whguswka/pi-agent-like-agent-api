// print-exit.ts 단위 시험: print/json 모드에서 마지막 assistant 메시지가 error/aborted 면 exit code 1
// 사용법: node tests/test_print_exit.mjs
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "../runtime/node_modules/jiti/lib/jiti.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const ext = await jiti.import(join(ROOT, "..", "profiles", "common", "agent-template", "extensions", "print-exit.ts"));

let fails = 0;
const check = (name, cond, detail = "") => {
	console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : ` -> ${JSON.stringify(detail)}`.slice(0, 700)));
	if (!cond) fails++;
};

const decide = ext.decideExitCode;
check("판정 함수 노출", typeof decide === "function");

check("error print -> 1", decide({ mode: "print", lastWasAssistant: true, lastStopReason: "error" }, 0) === 1);
check("aborted json -> 1", decide({ mode: "json", lastWasAssistant: true, lastStopReason: "aborted" }, undefined) === 1);
check("stop print -> 0", decide({ mode: "print", lastWasAssistant: true, lastStopReason: "stop" }, 0) === 0);
check("error 이미 5 -> 5", decide({ mode: "print", lastWasAssistant: true, lastStopReason: "error" }, 5) === 5);
check("assistant 아님 -> unchanged", decide({ mode: "print", lastWasAssistant: false, lastStopReason: "error" }, 0) === 0);
check("tui -> unchanged", decide({ mode: "tui", lastWasAssistant: true, lastStopReason: "error" }, 0) === 0);

function fakePi() {
	const handlers = {};
	const pi = {
		on: (e, f) => {
			handlers[e] = handlers[e] || [];
			handlers[e].push(f);
		},
	};
	const emit = async (e, ev, ctx) => {
		for (const f of handlers[e] || []) await f(ev, ctx);
	};
	const list = () => Object.keys(handlers);
	return { pi, emit, list };
}

// 전역 상태 초기화 (확장 모듈이 사용하는 객체를 그대로 두고 필드만 초기화)
const resetGlobalState = () => {
	const s = (globalThis.__piPrintExitState ||= { mode: undefined, lastStopReason: undefined, lastWasAssistant: false });
	s.mode = undefined;
	s.lastStopReason = undefined;
	s.lastWasAssistant = false;
	globalThis.__piPrintExitHooked = false;
};
resetGlobalState();

{
	const { pi, emit, list } = fakePi();
	ext.default(pi);
	console.log("handlers:", list());
	await emit("session_start", {}, { mode: "json" });
	await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] }, {});
	await emit("agent_settled", {}, {});
	const st = globalThis.__piPrintExitState;
	check("이벤트 후 state (json/error)", st.mode === "json" && st.lastWasAssistant === true && st.lastStopReason === "error", st);
	check("exit 판정", decide(st, 0) === 1);
}

{
	const { pi, emit } = fakePi();
	ext.default(pi);
	await emit("session_start", {}, { mode: "print" });
	await emit("agent_end", { messages: [{ role: "user" }, { role: "assistant", stopReason: "error" }] }, {});
	await emit("agent_settled", {}, {});
	check("마지막이 assistant 면 판정", decide(globalThis.__piPrintExitState, 0) === 1);
}

{
	const { pi, emit } = fakePi();
	ext.default(pi);
	await emit("session_start", {}, { mode: "print" });
	await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, {});
	check("stop 은 0", decide(globalThis.__piPrintExitState, 0) === 0);
}

{
	const { pi, emit } = fakePi();
	ext.default(pi);
	await emit("session_start", {}, { mode: "print" });
	await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }, { role: "user", content: "retry?" }] }, {});
	check("마지막이 assistant 가 아녀도 끝에서부터 찾은 assistant error -> 1", decide(globalThis.__piPrintExitState, 0) === 1);
}

// 확장이 등록한 process.on("exit") 훅이 테스트 프로세스의 종료 코드를 덮어쓰지 않도록,
// 마지막 상태를 tui/stop 으로 되돌린 뒤 종료한다.
resetGlobalState("tui");
process.exit(fails ? 1 : 0);
