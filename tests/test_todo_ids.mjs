// 구조화 todo(P1-1) 단위 시험: planTodo/replanTodo id 승계·채번, readTodo [id:...] 왕복(raw 선분리), normalizeStructuredTodo 검증·평탄화,
// mergeTodo planHistory(P2-2), fitPlan 필드 보존, boxLines [id:] 태그. 가짜 pi E2E 로 todo 도구(items·patch·continueTaskNo)와 신규 작업 승격(P0-3)을 본다.
// 사용법: node tests/test_todo_ids.mjs   (Node 20.15 이상. jiti 패턴은 test_modes.mjs 와 동일)
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createJiti } from "../runtime/node_modules/jiti/lib/jiti.mjs";

const jiti = createJiti(import.meta.url, { alias: { typebox: new URL("../runtime/node_modules/typebox/build/index.mjs", import.meta.url).href } });
const m = await jiti.import("../profiles/common/agent-template/extensions/modes.ts");
let fails = 0;
const check = (name, cond, detail = "") => {
	console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : "  -> " + JSON.stringify(detail)));
	if (!cond) fails++;
};
const tick = () => new Promise((r) => setTimeout(r, 20));
const meta = { project: "p", cwd: "/tmp/x", remote: false, request: "r" };
const maxP = (s) => Math.max(0, ...s.items.map((i) => Number(String(i.id || "").match(/^p(\d+)/)?.[1] || 0)).concat(0));

// ── 1. planTodo/replanTodo 채번 (설계 §6 #9: replanTodo 로 전혀 다른 계획을 주면 새 id 발급, 같은 계획이면 승계) ──
const S8 = Array.from({ length: 8 }, (_, i) => `단계${i + 1}`);
const p8 = m.planTodo(S8, 1000, meta);
check("planTodo 는 p1..p8 id 를 붙인다", p8.items.every((it, i) => it.id === `p${i + 1}`), p8.items.map((i) => i.id).join(","));
m.stepDone(p8, 1, 2000);
const same = m.replanTodo(p8, [...S8], 4000, meta);
check("같은 계획을 replan: p 최대값 불변(8)·id 전부 승계", maxP(same) === 8 && same.items.every((it, i) => it.id === `p${i + 1}`), same.items.map((i) => i.id).join(","));
check("끝난 단계 상태 보존(stepDone 반영)", same.items[0].status === "done", same.items[0]);
const rNew = m.replanTodo(p8, ["전혀 다른 일", "둘째"], 5000, { ...meta, request: "새 일" });
check("전혀 다른 계획 replan: fresh(새 created·request 갱신)", rNew.created === 5000 && rNew.request === "새 일", [rNew.created, rNew.request]);
check("전혀 다른 계획 replan: 새 id 발급(구 p1..p8 승계 없음)", rNew.items.every((it) => !/^p[1-8]$/.test(it.id || "")), rNew.items.map((i) => i.id));

// ── 2. readTodo [id:...] 왕복 (raw 선분리 → marks 0) ──
const r1 = m.readTodo("1. [~] 준비 [id:p1]\n2. [ ] 실행 [id:p2]");
check("readTodo: [id:] 태그 분리, marks 0", r1.marks === 0, r1.marks);
check("readTodo: 첫 줄 id 가 p1, text 가 태그 없이 '준비'", r1.lines[0]?.id === "p1" && r1.lines[0]?.text === "준비", r1.lines[0]);
check("todoNotes: [id:] 를 진행 표시로 오독한 경고 없음", !m.todoNotes(r1).some((x) => String(x).includes("진행 표시")), m.todoNotes(r1));

// ── 3. normalizeStructuredTodo: 중복 id·순환 parent·없는 parent 거부, 역순 입력 평탄화 ──
{
	const dup = m.normalizeStructuredTodo([{ id: "s1", title: "가", status: "todo" }, { id: "s1", title: "나", status: "todo" }]);
	check("중복 id 거부", Array.isArray(dup.errors) && dup.errors.length > 0, dup);
	const cyc = m.normalizeStructuredTodo([{ id: "a", title: "가", status: "todo", parent: "b" }, { id: "b", title: "나", status: "todo", parent: "a" }]);
	check("순환 parent 거부", Array.isArray(cyc.errors) && cyc.errors.length > 0, cyc);
	const orphan = m.normalizeStructuredTodo([{ id: "x", title: "가", status: "todo", parent: "없음" }]);
	check("없는 parent 거부", Array.isArray(orphan.errors) && orphan.errors.length > 0, orphan);
	const dfs = m.normalizeStructuredTodo([
		{ id: "s2", title: "둘째", status: "todo", parent: "s1", note: "확인: node t.mjs", files: ["a.ts"] },
		{ id: "s1", title: "첫째", status: "doing" },
	]);
	check("역순 입력도 평탄화: 부모 먼저, 자식 level 1", dfs.lines?.[0]?.id === "s1" && dfs.lines?.[1]?.level === 1 && dfs.lines?.[1]?.id === "s2", dfs.lines);
	check("note·files 보존", dfs.lines?.[1]?.note === "확인: node t.mjs" && Array.isArray(dfs.lines?.[1]?.files) && dfs.lines[1].files[0] === "a.ts", dfs.lines?.[1]);
}

// ── 4. mergeTodo replan:true → planHistory 에 남고 removed 는 비어야 함 (설계 §6 #9) ──
{
	const five = ["A1", "A2", "A3", "A4", "A5"].map((text, i) => ({ level: 0, text, status: i === 0 || i === 2 ? "done" : "todo" }));
	const st = m.mergeTodo(null, five, 1000, meta);
	const merged = m.mergeTodo(st, [{ level: 0, text: "A1", status: "done" }, { level: 0, text: "A2+A3", status: "doing" }], 3000, meta, { sameTask: true, replan: true });
	check("replan:true 통폐합: removed 비고 planHistory 1건", Array.isArray(merged.planHistory) && merged.planHistory.length === 1 && !(merged.removed || []).length, [merged.removed, merged.planHistory]);
	check("planHistory[0]: kind·fromCount·toCount·dropped 기록", merged.planHistory?.[0]?.kind === "merge" && merged.planHistory[0].fromCount === 5 && merged.planHistory[0].toCount === 2 && Array.isArray(merged.planHistory[0].dropped) && merged.planHistory[0].dropped.length > 0, merged.planHistory?.[0]);
	check("PLAN_HISTORY_MAX=20 상수 노출", m.PLAN_HISTORY_MAX === 20, m.PLAN_HISTORY_MAX);
}

// ── 5. fitPlan 통과 후 id·note·files·acceptance 보존 (설계 P1-1: fitPlan 이 필드를 던지지 않아야 함) ──
{
	const plan = { project: "p", cwd: "/tmp/x", remote: false, source: "plan", request: "r", created: 1, updated: 1, updates: 1,
		items: [
			{ level: 0, text: "첫째", status: "doing", id: "p1", note: "메모1", files: ["a.ts"], acceptance: "기준1" },
			{ level: 0, text: "둘째", status: "todo", id: "p2" },
		] };
	const lines = [{ level: 0, text: "첫째", status: "doing", id: "p1", note: "메모1", files: ["a.ts"], acceptance: "기준1" }, { level: 0, text: "둘째", status: "todo", id: "p2" }];
	const fit = m.fitPlan?.(plan, m.parseTodo("- [~] 첫째A\n- [ ] 둘째B"));
	check("fitPlan 이 통과(값 반환)", Array.isArray(fit) && fit.length === 2, fit);
	check("fitPlan 통과 후 id 보존", !!fit && fit[0]?.id === "p1", fit?.map((i) => i.id));
	check("fitPlan 통과 후 note·files·acceptance 보존", !!fit && fit[0]?.note === "메모1" && fit[0]?.files?.[0] === "a.ts" && fit[0]?.acceptance === "기준1", fit?.[0]);
}

// ── 6. 가짜 pi E2E: todo 도구 items/patch/continueTaskNo, 신규 작업 승격(P0-3) ──
const AG = mkdtempSync(join(tmpdir(), "todo-ids-agent-"));
process.env.PI_CODING_AGENT_DIR = AG;
process.env.PI_COPILOT_USER_CONFIG = join(AG, "bridge.json");
writeFileSync(process.env.PI_COPILOT_USER_CONFIG, "{}");
process.env.PI_TODO_OPEN = "0";
globalThis.__piWorkDir = { remote: false, cwd: mkdtempSync(join(tmpdir(), "todo-ids-w-")) };
globalThis.__piMode = "auto";
const on = {}, tools = [], cmds = {}, notes = [], widgets = [], selectCalls = [];
m.default({
	on: (e, f) => ((on[e] ||= []).push(f)), registerCommand: (n, c) => (cmds[n] = c), registerTool: (t) => (tools[t.name] = t),
	sendUserMessage: () => {}, setModel: async () => true,
});
const ctx = { hasUI: true, isIdle: () => true, ui: { notify: (t) => notes.push(String(t)), setStatus() {}, setWidget: (k, v) => widgets.push({ k, v }), select: async (t2, opts) => { selectCalls.push(String(t2).split("\n")[0]); return opts[0]; }, confirm: async () => true } };
const board = () => JSON.parse(readFileSync(join(AG, "todo", "board.json"), "utf8"));
const doing = () => board().tasks.filter((t) => t.state === "doing").sort((a, b) => b.updated - a.updated)[0];
for (const f of on.session_start || []) await f({}, ctx);
await on.input[0]({ text: "구조화 목록 요청", source: "interactive" }, ctx);

// 6a. 신규 작업: 전부 [ ] 온 항목의 첫 leaf 승격(P0-3) + taskTitle
{
	const res = await tools.todo.execute("u1", { items: [
		{ id: "s1", title: "설정 확인", status: "todo", note: "bridge.json 확인", acceptance: "값 3개 확인" },
		{ id: "s1.1", title: "키 확인", status: "todo", parent: "s1" },
		{ id: "s2", title: "패치 적용", status: "todo" },
	], taskTitle: "todo 흐름 개선" }, undefined, undefined, ctx);
	const t = doing();
	check("E2E items: taskTitle 이 t.title, request 는 원본", t?.title === "todo 흐름 개선" && t.request === "구조화 목록 요청", t && [t.title, t.request]);
	check("E2E items: note·acceptance·level 보존", t.items[0].note === "bridge.json 확인" && t.items[0].acceptance === "값 3개 확인" && t.items[1].level === 1, t.items.map((i) => [i.id, i.level]));
	check("E2E items: 전부 todo 로 온 신규 작업 — 첫 leaf 승격 후 rollUp 로 머리도 doing (마지막은 todo)", t.items[0].status === "doing" && t.items[1].status === "doing" && t.items[2].status === "todo" && t.items[1].started !== null, t.items.map((i) => [i.id, i.status]));
	check("E2E 위젯 헤더에 진행 중 단계 표시", String(widgets.at(-1)?.v?.[0] || "").includes("진행 중"), widgets.at(-1)?.v?.[0]);
	void res;
}

// 6b. patch: id 우선 비교 → removed 0, 시작 시각 불변, 단계 변경 확인창 없음
{
	const started0 = doing().items[0].started;
	const full = (st) => ({ patch: [
		{ id: "s1", title: "설정 확인", status: st[0] },
		{ id: "s1.1", title: "키 확인", status: st[1] },
		{ id: "s2", title: "패치 적용", status: st[2] },
	] });
	await on.input[0]({ text: "같은 요청 안에서 목록 다듬기", source: "interactive" }, ctx);
	await tools.todo.execute("u2", full(["done", "done", "todo"]), undefined, undefined, ctx);
	await tools.todo.execute("u3", full(["done", "done", "doing"]), undefined, undefined, ctx);
	const t = doing();
	check("E2E patch: 같은 id 는 같은 단계(removed 0·시작 시각 불변)", !(t.removed || []).length && t.items[0].started === started0 && t.items[0].status === "done", [t.removed, [t.items[0].started, started0]]);
	check("E2E patch: patch 대상 id 가 없으면 명확한 오류", String((await tools.todo.execute("u4", { patch: [{ id: "없음", status: "done" }] }, undefined, undefined, ctx)).content[0].text).includes("id"));
	check("E2E todo: 인자 없으면 도움말", String((await tools.todo.execute("u5", {}, undefined, undefined, ctx)).content[0].text).includes("- [ ]"));
}

// 6c. 라운드 병합(P1-3): 끝난 작업 #1 을 continueTaskNo 로 되찾아 이어 붙임, id 충돌 시 r<rounds>- 접두사
{
	await tools.todo.execute("u6", { patch: [{ id: "s2", status: "done" }] }, undefined, undefined, ctx); // 같은 요청 안에서 전부 done
	writeFileSync(process.env.PI_COPILOT_USER_CONFIG, JSON.stringify({ todo_confirm: "change" }));
	await on.input[0]({ text: "2차 수정 라운드", source: "interactive" }, ctx); // 끝난 작업은 여기서 닫힘 (curId=null)
	await tick();
	const doneNo = board().tasks.at(-1)?.no;
	const before = board().tasks.at(-1)?.items?.length || 0;
	await tools.todo.execute("u7", { items: [{ id: "s9", title: "라운드 점검", status: "todo" }], continueTaskNo: doneNo }, undefined, undefined, ctx);
	const t = board().tasks.find((x) => x.no === doneNo);
	check("E2E continueTaskNo: 새 작업 없이 #N 재오픈·rounds 2", !!t && t.rounds === 2 && board().tasks.filter((x) => x.state === "doing").length === 1, board().tasks.map((x) => [x.no, x.state, x.rounds]));
	check("E2E 라운드: 1차 완료 항목 done 보존·새 항목이 뒤에 붙어 개수 +1·removed 0", t && t.items.length === before + 1 && t.items.slice(0, 3).every((it) => it.status === "done") && t.items.at(-1).text === "라운드 점검" && !(t.removed || []).length, t && [t.items.length, before, t.items.at(-1)]);
	await tools.todo.execute("u8", { patch: [{ id: "s9", status: "done" }] }, undefined, undefined, ctx);
	await on.input[0]({ text: "3차 수정 라운드", source: "interactive" }, ctx);
	await tick();
	await tools.todo.execute("u9", { items: [{ id: "s1", title: "설정 재확인", status: "todo" }], continueTaskNo: doneNo }, undefined, undefined, ctx);
	const t2 = board().tasks.find((x) => x.no === doneNo);
	check("E2E id 충돌 라운드: r<rounds>- 접두사 부여", t2?.rounds === 3 && t2.items.at(-1)?.id === "r3-s1" && t2.items.at(-1)?.text === "설정 재확인", t2 && [t2.rounds, t2.items.at(-1)]);
}

// 6d. PI_TODO_CONFIRM=0: 새 작업 등록 확인창 0건 (todo_confirm true 설정을 환경변수가 이김)
{
	writeFileSync(process.env.PI_COPILOT_USER_CONFIG, JSON.stringify({ todo_confirm: true }));
	process.env.PI_TODO_CONFIRM = "0";
	const n0 = selectCalls.length;
	await on.input[0]({ text: "확인 없이 새 일", source: "interactive" }, ctx);
	await tools.todo.execute("u10", { items: [{ id: "z1", title: "일을 시작", status: "doing" }] }, undefined, undefined, ctx);
	check("E2E PI_TODO_CONFIRM=0: 새 작업 확인창 0건", selectCalls.length === n0, selectCalls.slice(n0));
	delete process.env.PI_TODO_CONFIRM;
}

// 6e. 저장하는 글은 자르거나 나누지 않음: 앞부분이 같은 긴 단계, ' — ' 메모, 라벨. 화면에서만 라벨·메모를 뺌
{
	const A = "고객 주문 테이블의 중복 행을 찾아 지우는 스크립트를 작성하고 개발 DB 에서 확인";
	const B = "고객 주문 테이블의 중복 행을 찾아 지우는 스크립트를 작성하고 운영 DB 는 건드리지 않기";
	const C = "A: 결과를 표로 정리해서 보고서에 넣기 — 표는 다섯 줄을 넘기지 않고 합계 줄을 둠";
	const texts = () => doing().items.map((i) => i.text);
	await on.input[0]({ text: "긴 단계 (text)", source: "interactive" }, ctx);
	await tools.todo.execute("v1", { text: [A, B, C].map((x) => `- [ ] ${x}`).join("\n") }, undefined, undefined, ctx);
	check("긴 단계 text: 보낸 글 그대로 저장", JSON.stringify(texts()) === JSON.stringify([A, B, C]), texts());
	const w = String(widgets.at(-1)?.v?.[0] || "");
	check("화면: 긴 글은 그대로, 라벨·메모만 뺌", w.includes(A) && w.includes(B) && w.includes("결과를 표로 정리해서 보고서에 넣기") && !w.includes("A: 결과") && !w.includes("합계 줄"), w);
	await on.input[0]({ text: "긴 단계 (items)", source: "interactive" }, ctx);
	await tools.todo.execute("v2", { items: [A, B, C].map((title, i) => ({ id: `k${i}`, title, status: "todo", note: "메모" })) }, undefined, undefined, ctx);
	check("긴 단계 items: 메모를 함께 보내도 제목 글 그대로 저장", JSON.stringify(texts()) === JSON.stringify([A, B, C]) && doing().items[2].note === "메모", doing().items);
	// 앞 버전(2026-11-30.1)이 저장한 작업: id 없이 긴 글. 새 요청에서 같은 목록을 다시 보내면 같은 작업으로 이어지고 묻지 않음
	await tools.todo.execute("v3", { patch: [0, 1, 2].map((i) => ({ id: `k${i}`, status: "done" })) }, undefined, undefined, ctx);
	await on.input[0]({ text: "앞 버전의 작업", source: "interactive" }, ctx);
	await tools.todo.execute("v4", { text: `- [~] ${A}\n- [ ] ${B}\n- [ ] ${C}` }, undefined, undefined, ctx);
	const { no, items } = doing();
	check("앞 버전 모양: id 없이 글만", items.every((i) => !i.id && !i.title && !i.note), items);
	const [n0, s0] = [board().tasks.length, selectCalls.length];
	await on.input[0]({ text: "이어서 해줘", source: "interactive" }, ctx);
	await tools.todo.execute("v5", { text: `- [x] ${A}\n- [~] ${B}\n- [ ] ${C}` }, undefined, undefined, ctx);
	check("앞 버전의 긴 목록을 다시 보내면 같은 작업 (새 작업·확인 창 없음, 시작 시각 이어짐)", doing().no === no && board().tasks.length === n0 && selectCalls.length === s0 && doing().items[0].started === items[0].started, [doing().no, no, selectCalls.slice(s0)]);
}

// 6f. todo_title_model: 다듬은 제목은 화면용 title 에만, 글(text)은 그대로. 같은 글을 다시 보내면 이어 감
{
	const [realFetch, text] = [globalThis.fetch, doing().items[1].text];
	globalThis.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"titles":{"q1":"짧은 제목"}}' } }] }) });
	writeFileSync(process.env.PI_COPILOT_USER_CONFIG, JSON.stringify({ todo_title_model: "my-server/model-1", todo_confirm: false }));
	const ctx2 = { ...ctx, modelRegistry: { find: () => ({ baseUrl: "http://127.0.0.1:9" }), getApiKeyAndHeaders: async () => ({ ok: true }) } };
	await on.input[0]({ text: "작은 모델로 다듬기", source: "interactive" }, ctx2);
	await tools.todo.execute("w1", { items: [{ id: "q1", title: text, status: "doing" }] }, undefined, undefined, ctx2);
	await tick();
	const it = doing().items[0];
	check("todo_title_model: 글은 그대로, 화면에는 다듬은 제목", it.text === text && it.title === "짧은 제목" && String(widgets.at(-1)?.v?.[0]).includes("[~] 1 짧은 제목"), [it, widgets.at(-1)?.v?.[0]]);
	globalThis.fetch = realFetch;
	writeFileSync(process.env.PI_COPILOT_USER_CONFIG, "{}");
	await tools.todo.execute("w2", { patch: [{ id: "q1", status: "done" }] }, undefined, undefined, ctx);
	check("todo_title_model: 상태만 고치면 글과 제목이 이어짐", board().tasks.some((t) => t.items[0]?.text === text && t.items[0].title === "짧은 제목" && t.items[0].status === "done"), board().tasks.at(-1));
}

// 6g. /todo prune: 보관하지 못하면 작업판에서 지우지 않고, 옮겼다고 알리지 않음
{
	const old = Date.now() - 30 * 86_400_000;
	m.editBoard((b) => { for (const t of b.tasks) if (t.state === "done") [t.closed, t.updated] = [old, old]; });
	const arc = join(AG, "todo", "board-archive.json");
	const before = board().tasks.length;
	const [realNow, at] = [Date.now, Date.now()];
	writeFileSync(arc, "깨진 보관 파일");
	mkdirSync(`${arc}.bad-${at}`); // 깨진 파일을 옮겨 둘 이름이 폴더라 옮기지 못함
	Date.now = () => at;
	notes.length = 0;
	await cmds.todo.handler("prune 7", ctx);
	Date.now = realNow;
	check("prune 보관 실패: 작업판 그대로, 성공 알림 없음", board().tasks.length === before && readFileSync(arc, "utf8") === "깨진 보관 파일" && !notes.some((x) => x.includes("옮겼습니다")) && notes.some((x) => x.includes("그대로 두었습니다")), [before, board().tasks.length, notes]);
	notes.length = 0;
	await cmds.todo.handler("prune 7", ctx); // 이제 옆으로 옮길 수 있음
	check("prune 보관 성공: 옮긴 만큼 보관 파일에 있음", existsSync(arc) && board().tasks.length < before && JSON.parse(readFileSync(arc, "utf8")).tasks.length === before - board().tasks.length && notes.some((x) => x.includes("옮겼습니다")), [before, board().tasks.length, notes]);
}

// ── 7. P2-1 작업판 자동 보관: 레거시 단일 인자 호환 + 기간/paused 즉시 이관 + 아카이브 dedup + putTask 보존 ──
{
	const mk = (no, state, updated) => ({ id: `t${no}`, no, state, closed: state === "doing" ? null : updated, updated, created: 0, request: `r${no}`, source: "todo", items: [] });
	const nowP = 10 * 86_400_000;
	const big = { v: 2, tasks: Array.from({ length: 205 }, (_, i) => mk(i + 1, "done", i)) };
	m.pruneBoard(big);
	check("레거시 단일 인자 pruneBoard: BOARD_KEEP=200 개수만 이관 (일수·paused 미적용)", big.tasks.length === 200, big.tasks.length);
	const b3 = { v: 2, tasks: [mk(1, "done", nowP - 10 * 86_400_000), mk(2, "done", nowP - 9 * 86_400_000), mk(3, "paused", nowP - 4 * 86_400_000), mk(4, "doing", nowP)] };
	const moved = m.pruneBoard(b3, nowP, { board_keep_days: 7, board_paused_stale_days: 3, board_keep: 50 });
	check("pruneBoard(cfg): 10일 전 done 2건 + 4일 전 paused(dropped·autoPruned 전이) 즉시 이관, doing 잔류", moved.length === 3 && b3.tasks.length === 1 && b3.tasks[0].state === "doing" && moved.find((t) => t.no === 3)?.autoPruned === true && moved.find((t) => t.no === 3)?.state === "dropped", [b3.tasks.map((t) => t.state), moved.map((t) => t.no)]);
	writeFileSync(process.env.PI_COPILOT_USER_CONFIG, JSON.stringify({ board_keep_days: 7, board_keep: 50 })); // saveBoard 는 userConfig() 를 그대로 씀
	m.saveBoard({ v: 2, tasks: [mk(1, "done", nowP - 10 * 86_400_000)] }, nowP); // AG/todo/board-archive.json 에 id dedup 함께 저장
	m.saveBoard({ v: 2, tasks: [mk(1, "done", nowP - 10 * 86_400_000)] }, nowP);
	{
		const arc = JSON.parse(readFileSync(join(AG, "todo", "board-archive.json"), "utf8"));
		check("board-archive.json: 같은 id 재이관해도 중복 0건", arc.tasks.filter((x) => x.id === "t1").length === 1, arc.tasks.map((x) => x.id));
	}
	writeFileSync(process.env.PI_COPILOT_USER_CONFIG, "{}");
	// putTask planHistory 보존·20건 상한 (P2-2): 25건을 넣으면 마지막 20건만 남고 유실 없다
	{
		const base = m.mergeTodo(null, ["B1", "B2", "B3"].map((text, i) => ({ level: 0, text, status: i === 0 ? "done" : "todo" })), 1000, meta);
		const ph = Array.from({ length: 25 }, (_, k) => ({ at: 1000 + k, kind: "replan", fromCount: 3, toCount: 2, dropped: [{ text: `빼기${k}`, level: 0, status: "done", started: 1000, ended: 1000, at: 1000, why: "dropped" }] }));
		const state = { ...base, planHistory: ph };
		const task = { id: "x", no: 99, state: "doing", closed: null, ...state };
		m.putTask(task, state, 9000);
		check("putTask: planHistory 보존·PLAN_HISTORY_MAX=20 상한 (최근 것만)", (task.planHistory || []).length === 20 && task.planHistory[0].dropped[0].text === "빼기5" && task.planHistory.at(-1).dropped[0].text === "빼기24", [(task.planHistory || []).length, task.planHistory?.[0]?.dropped?.[0]?.text]);
	}
}

console.log(fails ? `RESULT: FAIL (${fails})` : "RESULT: PASS");
if (fails) process.exit(1);
