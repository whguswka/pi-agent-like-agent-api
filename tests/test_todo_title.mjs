// todo 제목 정제(P1-2) 단위 시험: lib/todo-title.ts 규칙 정제(라벨·메모 분리·작업 제목) + 선택적 경량 모델(getApiKeyAndHeaders 인증)
// 사용법: node tests/test_todo_title.mjs   (Node 20.15 이상. 저장소의 runtime/node_modules/jiti 로 .ts 를 불러옴)
// 기존 test_modes.mjs 와 같은 jiti 패턴.
import { createJiti } from "../runtime/node_modules/jiti/lib/jiti.mjs";
import { createServer } from "node:http";

const jiti = createJiti(import.meta.url, { alias: { typebox: new URL("../runtime/node_modules/typebox/build/index.mjs", import.meta.url).href } });
const t = await jiti.import("../profiles/common/agent-template/extensions/lib/todo-title.ts");
let fails = 0;
const check = (name, cond, detail = "") => {
	console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : "  -> " + JSON.stringify(detail)));
	if (!cond) fails++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── 1단계: 규칙 정제 (설계 §6 #1 — A:/B1:/1: 라벨 제거, S3:/V2:/L1: 기술 약어 100% 보존) ──
check("숫자 라벨 제거: '1: fit() 절단'", eq(t.sanitizeTodoItem("1: fit() 색상 절단"), { text: "fit() 색상 절단" }), t.sanitizeTodoItem("1: fit() 색상 절단"));
check("점 숫자 라벨 제거: '2.1) 단계'", eq(t.sanitizeTodoItem("2.1) 단계 확인"), { text: "단계 확인" }), t.sanitizeTodoItem("2.1) 단계 확인"));
check("알파벳 라벨 제거: 'A: ctx 변경'", eq(t.sanitizeTodoItem("A: ctx 변경"), { text: "ctx 변경" }), t.sanitizeTodoItem("A: ctx 변경"));
check("B1 라벨(요청문에 같은 라벨) 제거", eq(t.sanitizeTodoItem("B1: 3행 예약", "B1: 3행 예약을 해줘"), { text: "3행 예약" }), t.sanitizeTodoItem("B1: 3행 예약", "B1: 3행 예약을 해줘"));
check("A+B 라벨 제거", eq(t.sanitizeTodoItem("A+B: 합치기"), { text: "합치기" }), t.sanitizeTodoItem("A+B: 합치기"));
check("기술 약어 S3: 100% 보존", eq(t.sanitizeTodoItem("S3: 버킷 삭제 확인"), { text: "S3: 버킷 삭제 확인" }), t.sanitizeTodoItem("S3: 버킷 삭제 확인"));
check("기술 약어 V2: 100% 보존", eq(t.sanitizeTodoItem("V2: 스키마 검증"), { text: "V2: 스키마 검증" }), t.sanitizeTodoItem("V2: 스키마 검증"));
check("기술 약어 L1: 100% 보존", eq(t.sanitizeTodoItem("L1: 캐시 점검"), { text: "L1: 캐시 점검" }), t.sanitizeTodoItem("L1: 캐시 점검"));
check("요청문에 없는 한 글자+숫자 라벨은 보존 (W9:)", eq(t.sanitizeTodoItem("W9: 무엇"), { text: "W9: 무엇" }), t.sanitizeTodoItem("W9: 무엇"));
check("빈 항목·undefined 안전", eq(t.sanitizeTodoItem(""), { text: "" }) && eq(t.sanitizeTodoItem(undefined), { text: "" }), t.sanitizeTodoItem(undefined));
{
	const long = t.sanitizeTodoItem("A: ctx 변경 — 320% 확인 결과를 다음 단계에 반영하고 배치까지 끝낸다", "");
	check("28자 초과: 라벨 제거 + ' — ' 뒤를 note 로 분리", long.text === "ctx 변경" && long.note === "320% 확인 결과를 다음 단계에 반영하고 배치까지 끝낸다", long);
	const par = t.sanitizeTodoItem("패치셋을 만들고 드라이 런과 백업까지 확인 합니다 (오늘 안에 마무리)", "");
	check("28자 초과: 끝 (…) 를 note 로 분리", par.note?.startsWith("(") && par.text.length <= 32, par);
	check("긴 제목도 글자 수로 자르지 않음", eq(t.sanitizeTodoItem("가".repeat(40)), { text: "가".repeat(40) }), t.sanitizeTodoItem("가".repeat(40)));
}

// ── 작업 제목 정제 (cleanRequestTitle: # 헤딩 우선, 머리말 '너는 검토자가 아니라' 건너뜀) ──
check("첫 # 헤딩 선택", t.cleanRequestTitle("# 구현 지시 — todo 흐름\n## 이어받기\n너는…") === "구현 지시 — todo 흐름", t.cleanRequestTitle("# 구현 지시 — todo 흐름\n## 이어받기"));
check("머리말 줄 건너뛰고 실질 첫 줄", t.cleanRequestTitle("너는 검토자가 아니라 구현 작업자다.\n두 번째가 실질 첫 줄") === "두 번째가 실질 첫 줄", t.cleanRequestTitle("너는 검토자가 아니라 구현 작업자다.\n두 번째가 실질 첫 줄"));
check("빈 요청은 빈 제목", t.cleanRequestTitle("") === "" && t.cleanRequestTitle(undefined) === "", t.cleanRequestTitle(""));

// ── 모델 id 파싱 (splitModelId: 첫 / 기준 provider/id) ──
check("모델 id 는 첫 / 기준 provider/id", eq(t.splitModelId("my-server/small/model-1"), { provider: "my-server", id: "small/model-1" }), t.splitModelId("my-server/small/model-1"));
check("/' 없음이면 무효", t.splitModelId("model-1") === null);

// ── 2단계: 경량 모델 (getApiKeyAndHeaders 인증, 목 서버) ──
// 목 모델 서버: /chat/completions 에 JSON {taskTitle, titles} 응답. Authorization 헤더 확인용.
let srvCalls = 0;
const srv = createServer((req, res) => {
	srvCalls++;
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ choices: [{ message: { content: '```json\n{"taskTitle":"todo 제목 정제","titles":{"s1":"설정 확인","s9":"모르는 id"}}\n```' } }] }));
	});
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;

const mkRegistry = (auth = { ok: true, apiKey: "k", headers: { "X-Key": "1" }, baseUrl: `http://127.0.0.1:${port}` }) => ({
	find: (p, id) => (p === "my-server" && id === "small/model-1" ? { baseUrl: auth.baseUrl ?? "" } : undefined),
	getApiKeyAndHeaders: async () => auth,
});

check("모델 설정 없으면 null", (await t.refineTitles("", [{ id: "s1", text: "가" }], "r", mkRegistry())) === null);
check("items 없으면 null", (await t.refineTitles("my-server/small/model-1", [], "r", mkRegistry())) === null);
{
	const out = await t.refineTitles("my-server/small/model-1", [{ id: "s1", text: "A: 설정 확인" }, { id: "s2", text: "키 확인" }], "r", mkRegistry());
	check("목 서버 성공: taskTitle·요청한 id 의 titles 만 반영 (모르는 id 걸러짐)", !!out && out.taskTitle === "todo 제목 정제" && eq(out.titles, { s1: "설정 확인" }), out);
	check("요청 시 서버 1회 호출", srvCalls === 1, srvCalls);
}
check("getApiKeyAndHeaders !ok 이면 null (1단계 결과 유지)", (await t.refineTitles("my-server/small/model-1", [{ id: "s1", text: "가" }], "r", mkRegistry({ ok: false, error: "no key" }))) === null);
check("레지스트리에 없는 모델이면 null", (await t.refineTitles("other/foo", [{ id: "s1", text: "가" }], "r", mkRegistry())) === null);

// ── 타임아웃: 응답을 늦게 보내는 서버 against 50ms timeout ──
const slow = createServer(() => { /* 아무것도 안 보내고 붙잡는다 */ });
await new Promise((r) => slow.listen(0, "127.0.0.1", r));
{
	const t0 = Date.now();
	const out = await t.refineTitles("my-server/small/model-1", [{ id: "s1", text: "가" }], "r", { find: (p, id) => (p === "my-server" && id === "small/model-1" ? { baseUrl: `http://127.0.0.1:${slow.address().port}` } : undefined), getApiKeyAndHeaders: async () => ({ ok: true }) }, 50);
	const dt = Date.now() - t0;
	check("서버 무응답 시 타임아웃(50ms)으로 null", out === null && dt < 5000, { out, dt });
}
slow.close();
srv.close();

console.log(fails ? `RESULT: FAIL (${fails})` : "RESULT: PASS");
if (fails) process.exit(1);
