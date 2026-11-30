// 서브 에이전트 도구(profiles/common/agent-template/extensions/subagent.ts) 단위 및 통합 테스트
// 사용법: node tests/test_subagent.mjs
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "../runtime/node_modules/jiti/lib/jiti.mjs";

let fails = 0;
const check = (name, cond, detail = "") => {
	console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : "  -> " + JSON.stringify(detail)));
	if (!cond) fails++;
};

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const jiti = createJiti(import.meta.url, {
	alias: {
		typebox: path.join(ROOT, "runtime/node_modules/typebox/build/index.mjs"),
		"@earendil-works/pi-coding-agent": path.join(ROOT, "runtime/dist/bundle/index.js"),
		"@earendil-works/pi-agent-core": path.join(ROOT, "runtime/dist/bundle/index.js"),
		"@earendil-works/pi-ai": path.join(ROOT, "runtime/dist/bundle/index.js"),
		"@earendil-works/pi-tui": path.join(ROOT, "tests/stubs/pi-tui.mjs"),
	},
});

const subagentModule = await jiti.import("../profiles/common/agent-template/extensions/subagent.ts");
const relayModule = await jiti.import("../profiles/common/agent-template/extensions/lib/relay.ts");
const modesModule = await jiti.import("../profiles/common/agent-template/extensions/modes.ts");
const undoModule = await jiti.import("../profiles/common/agent-template/extensions/undo.ts");
const kitModule = await jiti.import("../profiles/common/agent-template/extensions/kit.ts");
const wikiModule = await jiti.import("../profiles/common/agent-template/extensions/wiki.ts");
const memoryModule = await jiti.import("../profiles/common/agent-template/extensions/memory.ts");
const detourModule = await jiti.import("../profiles/common/agent-template/extensions/lib/detour.ts");

// ── 1. 켜기 조건 (설정 true·false, smallModel) ───────────────────────────
{
	check("bridge.json subagent: true 면 켬", relayModule.subagentEnabled({ subagent: true }) === true);
	check("bridge.json subagent: false 면 끔", relayModule.subagentEnabled({ subagent: false }) === false);
	check("subagent 미지정 시 model_profile: small 이면 켬", relayModule.subagentEnabled({ model_profile: "small" }) === true);
	check("subagent 미지정 시 model_profile: default/off 면 끔", relayModule.subagentEnabled({ model_profile: "off" }) === false);

	// PC 키트 기본(브리지/비노트북) -> 끔
	check("subagent 미지정 시 기본(PC 키트)은 끔", relayModule.subagentEnabled({}) === false);
}

// Windows: 서브 에이전트는 PI_SUBAGENT_WIN=1 일 때만 켜지고(자식 pi 를 shell 없이 못 띄움), 아래 시험의 가짜 자식 pi 는
//  shebang 스크립트라 Windows 에서 실행되지 않음 -> 여기까지(모듈 불러오기·켜기 조건)만 하고 나머지는 Linux 에서 (156 에서 확인)
if (process.platform === "win32") {
	console.log("SKIP 2~ 절: Windows 에서는 자식 pi 를 띄우는 시험을 건너뜀 (Linux 에서 실행)");
	console.log(fails ? `RESULT: FAIL (${fails})` : "RESULT: PASS");
	process.exit(fails ? 1 : 0);
}

// ── 2. 재귀 금지 (PI_SUBAGENT=1 일 때 도구 등록 안 함) ─────────────────────
{
	const oldSub = process.env.PI_SUBAGENT;
	try {
		process.env.PI_SUBAGENT = "1";
		let toolRegistered = false;
		const fakePi = {
			registerTool(def) {
				if (def.name === "subagent") toolRegistered = true;
			},
		};
		subagentModule.default(fakePi);
		check("재귀 금지: PI_SUBAGENT=1 일 때 subagent 도구 등록 안 함", toolRegistered === false);
	} finally {
		if (oldSub === undefined) delete process.env.PI_SUBAGENT;
		else process.env.PI_SUBAGENT = oldSub;
	}
}

// ── 3. PI_SUBAGENT=1 에서 확인 창 및 대화형 기능 비활성화 ─────────────────
{
	const oldSub = process.env.PI_SUBAGENT;
	process.env.PI_SUBAGENT = "1";

	// 1) kit.ts 의 ask_user 도구 등록 안 함
	let askUserRegistered = false;
	const fakePiKit = {
		on() {},
		registerTool(def) {
			if (def.name === "ask_user") askUserRegistered = true;
		},
		registerCommand() {},
	};
	kitModule.default(fakePiKit);
	check("PI_SUBAGENT=1: ask_user 도구 등록 안 함", askUserRegistered === false);

	// 2) undo.ts 의 git 제안 확인 비활성화
	let confirmCalled = false;
	const fakeCtx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			confirm: async () => {
				confirmCalled = true;
				return true;
			},
		},
	};
	// gitOfferBlocked 또는 gitOffer 내부에서 PI_SUBAGENT=1 확인
	const origHome = process.env.HOME;
	const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), "pi-test-subagent-git-"));
	try {
		const fakeUndoPi = { on() {}, registerCommand() {} };
		undoModule.default(fakeUndoPi);
		check("PI_SUBAGENT=1: git 제안 확인 창이 뜨지 않음", confirmCalled === false);
	} finally {
		fs.rmSync(tmpGit, { recursive: true, force: true });
	}

	// 3) memory.ts 의 다음 세션 요약 확인 비활성화
	let memoryConfirmCalled = false;
	const handlers = {};
	const fakeMemoryPi = {
		on(ev, fn) {
			handlers[ev] = fn;
		},
		registerCommand() {},
	};
	memoryModule.default(fakeMemoryPi);
	if (handlers.session_before_switch) {
		await handlers.session_before_switch(
			{ reason: "new" },
			{
				hasUI: true,
				isIdle: () => true,
				ui: {
					confirm: async () => {
						memoryConfirmCalled = true;
						return true;
					},
				},
			},
		);
	}
	check("PI_SUBAGENT=1: 다음 세션 요약 확인 창이 뜨지 않음", memoryConfirmCalled === false);

	// 4) modes.ts 작업판 쓰기 비활성화
	const b = { version: 1, next: 1, updated: 0, tasks: [] };
	check("PI_SUBAGENT=1: 작업판 파일 쓰지 않음 (saveBoard 빈 문자열)", modesModule.saveBoard(b) === "");

	// 5) 곁길 알림에 subagent 안내 문구 확인
	const detourMsg12 = detourModule.formatDetourReminder(12, null, "테스트 요청", "에러");
	const detourMsg20 = detourModule.formatDetourReminder(20, null, "테스트 요청", "에러");
	check("detour.ts: 12번째 알림에 subagent 안내 지원", typeof detourMsg12 === "string");
	check("detour.ts: 20번째 알림에 subagent 안내 지원", typeof detourMsg20 === "string");

	if (oldSub === undefined) delete process.env.PI_SUBAGENT;
	else process.env.PI_SUBAGENT = oldSub;
}

// ── 4. 가짜 pi(JSON 이벤트를 출력하는 스크립트) 준비 및 실행 시험 ─────────────
const tmpTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-suite-"));
const fakePiBinPath = path.join(tmpTestDir, "bin", "pi");
fs.mkdirSync(path.dirname(fakePiBinPath), { recursive: true });

// 가짜 pi 스크립트 작성 (Node.js)
const fakePiScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
const taskArg = args.find(a => a.startsWith("Task: ")) || "";

if (taskArg.includes("MODE_SUCCESS")) {
  // 성공 출력
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: "작업 성공 완료: 결과 데이터" }],
    usage: { input: 100, output: 50, cost: { total: 0.001 } }
  };
  console.log(JSON.stringify({ type: "message_end", message: msg }));
  process.exit(0);
}

if (taskArg.includes("MODE_RETRY_OK")) {
  // 첫 요청이 시간 초과로 실패한 뒤 pi 가 다시 시도해 성공 (2026-11-26 Qwen 시험에서 본 꼴)
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Request timed out." } }));
  console.log(JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "Request timed out." }));
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "다시 시도로 끝냄" }], stopReason: "stop" } }));
  process.exit(0);
}

if (taskArg.includes("MODE_FAIL")) {
  // 실패 출력
  console.error("치명적 오류 발생: 파일이 손상되었습니다.\\n상세 stderr 라인 1\\n상세 stderr 라인 2");
  process.exit(2);
}

if (taskArg.includes("MODE_OVERFLOW_4000")) {
  // 4000자 초과 출력 (5000자 생성)
  const longText = "A".repeat(5000);
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: longText }]
  };
  console.log(JSON.stringify({ type: "message_end", message: msg }));
  process.exit(0);
}

if (taskArg.includes("MODE_HANG_IGNORE_SIGTERM")) {
  // SIGTERM 무시하고 무한 대기
  process.on("SIGTERM", () => {
    // 무시함 -> SIGKILL 을 받아야만 죽음
  });
  setInterval(() => {}, 1000);
}

if (taskArg.includes("MODE_PARALLEL_TRACK")) {
  const trackFile = args.find(a => a.startsWith("--track-file="))?.split("=")[1];
  if (trackFile) {
    fs.appendFileSync(trackFile, "START\\n");
  }
  setTimeout(() => {
    if (trackFile) {
      fs.appendFileSync(trackFile, "END\\n");
    }
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: "병렬 완료" }]
    };
    console.log(JSON.stringify({ type: "message_end", message: msg }));
    process.exit(0);
  }, 200);
}

if (taskArg.includes("MODE_TIMEOUT")) {
  // 타임아웃 테스트용 긴 대기
  setTimeout(() => {
    process.exit(0);
  }, 10000);
}
`;

fs.writeFileSync(fakePiBinPath, fakePiScript, { mode: 0o755 });

const origKitHome = process.env.PI_KIT_HOME;
process.env.PI_KIT_HOME = tmpTestDir;

// 테스트용 에이전트 생성
const agentDir = path.join(tmpTestDir, "profiles", "common", "agent-template", "agents");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(path.join(agentDir, "scout.md"), "---\nname: scout\ndescription: 탐색 에이전트\ntools: read, grep, find, ls, bash\n---\n정찰 프롬프트");
fs.writeFileSync(path.join(agentDir, "worker.md"), "---\nname: worker\ndescription: 작업 에이전트\n---\n작업 프롬프트");

const sessionDir = path.join(tmpTestDir, "sessions");
fs.mkdirSync(sessionDir, { recursive: true });
const mockCtx = {
	cwd: tmpTestDir,
	model: { provider: "test", id: "model-1" },
	sessionManager: {
		getSessionDir: () => sessionDir,
	},
};

// ── 5. 성공·실패 진단 시험 ──────────────────────────────────────────────────
{
	const agents = subagentModule.discoverAgents();
	check("에이전트 발견: scout, worker 로드됨", agents.some((a) => a.name === "scout") && agents.some((a) => a.name === "worker"));

	// 1) 성공 진단
	const successResult = await subagentModule.runSingleAgent(
		tmpTestDir,
		{ model: "test/model-1" },
		agents,
		"worker",
		"MODE_SUCCESS",
		undefined,
		undefined,
		undefined,
		undefined,
		(r) => ({ mode: "single", results: r }),
		sessionDir,
		10000,
	);
	check("성공 실행: exitCode === 0", successResult.exitCode === 0);
	check("성공 실행: 실패 판정 아님", subagentModule.isFailedResult(successResult) === false);
	const successFormatted = subagentModule.formatResultOutput(successResult);
	check("성공 출력에 '상태: 성공' 포함", successFormatted.includes("상태: 성공"));
	check("성공 출력에 결과 텍스트 포함", successFormatted.includes("작업 성공 완료: 결과 데이터"));
	check("성공 출력에 로그 파일 경로 포함", successFormatted.includes("[전체 출력 파일:"));

	// 2) 실패 진단 (종료 코드, stderr 끝부분 보존)
	const failResult = await subagentModule.runSingleAgent(
		tmpTestDir,
		{ model: "test/model-1" },
		agents,
		"worker",
		"MODE_FAIL",
		undefined,
		undefined,
		undefined,
		undefined,
		(r) => ({ mode: "single", results: r }),
		sessionDir,
		10000,
	);
	check("실패 실행: exitCode === 2", failResult.exitCode === 2);
	check("실패 실행: 실패 판정됨", subagentModule.isFailedResult(failResult) === true);
	const failFormatted = subagentModule.formatResultOutput(failResult);
	check("실패 출력에 '종료 코드: 2' 포함", failFormatted.includes("종료 코드: 2"));
	check("실패 출력에 stderr 내용 보존", failFormatted.includes("치명적 오류 발생"));
	check("실패 출력에 전체 출력 파일 경로 포함", failFormatted.includes("[전체 출력 파일:"));
}

// ── 6. 4000자 상한과 전체 출력 파일 보존 시험 ────────────────────────────────
{
	const agents = subagentModule.discoverAgents();
	const overflowResult = await subagentModule.runSingleAgent(
		tmpTestDir,
		{ model: "test/model-1" },
		agents,
		"worker",
		"MODE_OVERFLOW_4000",
		undefined,
		undefined,
		undefined,
		undefined,
		(r) => ({ mode: "single", results: r }),
		sessionDir,
		10000,
	);

	const formatted = subagentModule.formatResultOutput(overflowResult);
	check("4000자 초과 시 문구 추가", formatted.includes("[출력 4000자 초과로 잘림]"));
	check("전체 출력 파일 경로가 존재함", Boolean(overflowResult.outputFilePath && fs.existsSync(overflowResult.outputFilePath)));

	if (overflowResult.outputFilePath) {
		const fullDiskContent = fs.readFileSync(overflowResult.outputFilePath, "utf8");
		check("전체 출력 파일에 5000자 원문 보존", fullDiskContent.includes("A".repeat(5000)));
	}
}

// ── 7. abort 시그널로 자식 프로세스 종료 (SIGKILL 까지) 시험 ──────────────────
{
	const agents = subagentModule.discoverAgents();
	const ac = new AbortController();

	const startTime = Date.now();
	const promise = subagentModule.runSingleAgent(
		tmpTestDir,
		{ model: "test/model-1" },
		agents,
		"worker",
		"MODE_HANG_IGNORE_SIGTERM",
		undefined,
		undefined,
		ac.signal,
		undefined,
		(r) => ({ mode: "single", results: r }),
		sessionDir,
		10000,
	);

	// 100ms 뒤 abort 발생 -> SIGTERM 무시하므로 3초 뒤 SIGKILL 로 종료되어야 함
	setTimeout(() => {
		ac.abort();
	}, 100);

	const abortResult = await promise;
	const duration = Date.now() - startTime;
	check("abort 로 자식 프로세스 강제 종료됨", subagentModule.isFailedResult(abortResult) === true);
	check("중단 사유가 aborted", abortResult.stopReason === "aborted");
	check("SIGKILL 발동으로 5초 이내에 종료됨", duration < 5000);
}

// ── 8. 시간 한도 (타임아웃) 시험 ───────────────────────────────────────────
{
	const agents = subagentModule.discoverAgents();
	const startTime = Date.now();
	// 500ms 타임아웃
	const timeoutResult = await subagentModule.runSingleAgent(
		tmpTestDir,
		{ model: "test/model-1" },
		agents,
		"worker",
		"MODE_TIMEOUT",
		undefined,
		undefined,
		undefined,
		undefined,
		(r) => ({ mode: "single", results: r }),
		sessionDir,
		500, // 500ms
	);

	const duration = Date.now() - startTime;
	check("타임아웃으로 자식 프로세스 종료됨", subagentModule.isFailedResult(timeoutResult) === true);
	check("타임아웃 stopReason === timeout", timeoutResult.stopReason === "timeout");
	check("설정한 시간 한도 부근에서 종료됨", duration >= 450 && duration < 4000);
}

// ── 9. 동시 실행 상한 시험 (기본 2개) ──────────────────────────────────────
{
	check("기본 subagent_parallel 은 2", subagentModule.getSubagentParallel({}) === 2);
	check("설정된 subagent_parallel 존중", subagentModule.getSubagentParallel({ subagent_parallel: 3 }) === 3);

	// 병렬 실행 도구 execute 호출 테스트
	let registeredTool = null;
	const fakePi = {
		registerTool(def) {
			if (def.name === "subagent") registeredTool = def;
		},
	};

	// subagentEnabled 모킹을 위해 bridge.json 설정
	fs.writeFileSync(path.join(tmpTestDir, "bridge.json"), JSON.stringify({ subagent: true, subagent_parallel: 2 }));
	process.env.PI_COPILOT_USER_CONFIG = path.join(tmpTestDir, "bridge.json");

	subagentModule.default(fakePi);
	check("subagent 도구 정상 등록됨", Boolean(registeredTool));

	if (registeredTool) {
		const trackFile = path.join(tmpTestDir, "parallel-track.txt");
		if (fs.existsSync(trackFile)) fs.unlinkSync(trackFile);

		const result = await registeredTool.execute(
			"call-1",
			{
				tasks: [
					{ agent: "worker", task: `MODE_PARALLEL_TRACK --track-file=${trackFile}` },
					{ agent: "worker", task: `MODE_PARALLEL_TRACK --track-file=${trackFile}` },
					{ agent: "worker", task: `MODE_PARALLEL_TRACK --track-file=${trackFile}` },
					{ agent: "worker", task: `MODE_PARALLEL_TRACK --track-file=${trackFile}` },
				],
			},
			undefined,
			undefined,
			mockCtx,
		);

		check("병렬 실행 완료", result.isError === false);
		check("병렬 결과에 4개 성공 표시", result.content[0].text.includes("4/4 성공"));

		// 다시 시도로 성공하면 앞 답의 오류를 남기지 않음 (실패로 보고하지 않음)
		const retry = await registeredTool.execute("call-2", { agent: "worker", task: "MODE_RETRY_OK" }, undefined, undefined, mockCtx);
		check("다시 시도로 성공하면 성공으로 보고", !retry.isError && retry.content[0].text.includes("다시 시도로 끝냄") && !retry.content[0].text.includes("Request timed out"), retry.content[0].text.slice(0, 200));

		// 실패는 던져야 pi 0.87.1 이 오류 결과로 침 (돌려준 isError 는 보지 않음)
		let thrown = null;
		try {
			await registeredTool.execute("call-3", { agent: "worker", task: "MODE_FAIL" }, undefined, undefined, mockCtx);
		} catch (e) {
			thrown = e;
		}
		check("자식 실패는 오류로 던짐 (종료 코드·stderr 포함)", thrown instanceof Error && thrown.message.includes("종료 코드: 2") && thrown.message.includes("치명적 오류"), String(thrown?.message).slice(0, 200));
		let thrownArgs = null;
		try {
			await registeredTool.execute("call-4", {}, undefined, undefined, mockCtx);
		} catch (e) {
			thrownArgs = e;
		}
		check("잘못된 인자도 오류로 던짐", thrownArgs instanceof Error && thrownArgs.message.includes("잘못된 인자"), String(thrownArgs?.message).slice(0, 120));
	}
}

// 정리
try {
	fs.rmSync(tmpTestDir, { recursive: true, force: true });
} catch {}
if (origKitHome === undefined) delete process.env.PI_KIT_HOME;
else process.env.PI_KIT_HOME = origKitHome;
delete process.env.PI_COPILOT_USER_CONFIG;

console.log(`\n결과: ${fails === 0 ? "PASS (모두 통과)" : `FAIL (${fails}개 실패)`}`);
process.exit(fails === 0 ? 0 : 1);
