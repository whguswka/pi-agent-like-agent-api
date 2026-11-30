/**
 * pi 안에서 보는 도움말과 상태
 *
 *  /kit     한글 빠른 도움말 (키, 세션, 명령·스킬 목록, 설정 파일 위치). 명령·스킬은 ~/.pi/agent 에 있는 것을 그대로 보여 줌
 *  /doctor  상태 요약: pc 설정은 copilot/diag.py --report (버전 번호, Node, 중계 서버, 전용 창, 모델, 최근 요청, 최근 로그),
 *           jupyter 설정은 버전 번호와 Node 확인. 문제가 생기면 이 화면을 찍어 보내면 된다
 *  /kit share <폴더>    팀이 같이 쓰는 폴더(공유 드라이브 등)의 skills·prompts 를 settings.json 에 등록하고 바로 다시 읽음
 *  /kit unshare <폴더>  등록을 뺌.  /kit share (폴더 없이) 는 지금 등록된 폴더를 보여 줌
 *  /kit env   지금 실행 위치(jupyter 모드면 노트북, 아니면 이 컴퓨터)의 OS·Python·주요 패키지·GPU·CUDA·이미지 버전을 조사해
 *             보여 주고, 원하면 내 지침(~/.pi/agent/AGENTS.md)의 '실행 환경' 부분에 적는다 (다음 요청부터 그 버전에 맞춰 일함)
 *  /watch <로그>  오래 걸리는 작업(학습 등)의 로그를 30초마다 확인해 아래 상태 줄에 마지막 줄을 보여 주고, "[pi-done] exit=N" 줄이
 *             생기면 벨과 알림. /watch 지금 상태 · /watch 보내기 [요청] 로그 끝부분을 pi 에게 · /watch 끄기 (작업은 그대로 돎).
 *             bash 결과에 "[pi-watch] <로그>" 줄이 있으면 저절로 시작한다 (kubeflow-notebook 스킬의 실행 방식)
 *  /context  다음 요청에 들어가는 것(지침의 부분마다, 도구 설명, 대화 기록)이 몇 자인지 (2026-11-05, Claude Code 의 /context 를 보고.
 *             사내AI 한 번 1만 자 한도·Copilot 이 느릴 때 무엇이 큰지 보려고). 모델에게 묻지 않음
 * /kit·/doctor·/context 는 편집기 위에 띄우고, 다음 요청을 보내거나 같은 명령을 다시 입력하면 닫는다. LLM 에게는 보내지 않는다.
 *  ask_user 도구  모델이 사용자만 정할 수 있는 것을 고르기 창으로 묻고 답을 받아 이어서 일한다 (한 요청에 두 번까지, Esc 면 묻지 말고 정리)
 */

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, promises as fsp, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { localPython, NB_FIND_PY, pythonCandidates, runProc } from "./lib/python.ts";
import {
	call, decodeText, isBridge as relayIsBridge, isTaskRequest, isVerbalAnswer, msgText, nbRun, type RelayError,
	shouldBounceTextOnly, shown as shownPath, shq, smallModel, type Target, target, TEXT_ONLY_BOUNCE_PROMPT,
	transformInput, workDir,
} from "./lib/relay.ts";
import {
	doctorPruneSummary, getPruneAt, maybePruneToolResultsForContext, pruneToolResultsEnabled, resetPruneState,
	textCharsOf,
} from "./lib/prune.ts";

const agentDirRaw = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const kitHome = process.env.PI_KIT_HOME || "";
/** 보여 줄 경로: 슬래시로, 사용자 폴더 아래면 ~ 로 줄여서 */
const tilde = (p: string) => {
	const s = p.split("\\").join("/");
	const h = homedir().split("\\").join("/");
	return s.toLowerCase().startsWith(h.toLowerCase() + "/") ? "~" + s.slice(h.length) : s;
};
const agentDir = agentDirRaw;
const A = tilde(agentDirRaw);
const read = (p: string) => {
	try {
		return readFileSync(p, "utf8");
	} catch {
		return "";
	}
};
const version = () => read(join(process.env.PI_KIT_HOME || kitHome, "VERSION")).trim() || "?";
// 프로세스가 처음 확장을 읽을 때의 VERSION 을 globalThis 에 한 번 기억 (확장을 다시 만들어도 덮어쓰지 않음)
const G = globalThis as any;
G.__piKitLoadedVersion ||= version();

export const getLoadedVersion = () => (globalThis as any).__piKitLoadedVersion || "?";

export function checkVersionChange(ctx?: any): string | null {
	const loaded = (globalThis as any).__piKitLoadedVersion || "?";
	const disk = version();
	if (loaded === "?" || disk === "?" || disk === loaded) return null;
	const warned: Set<string> = ((globalThis as any).__piKitWarnedVersions ||= new Set<string>());
	if (warned.has(disk)) return null;
	warned.add(disk);
	const msg = `새 버전 ${disk} 이 깔렸습니다. 이 pi 는 ${loaded} 으로 돌고 있습니다. pi 를 끄고 다시 켜세요.`;
	ctx?.ui?.notify?.(msg, "warning");
	return msg;
}

export function doctorVersionSummary(): string {
	const disk = version();
	const loaded = (globalThis as any).__piKitLoadedVersion || "?";
	if (loaded !== "?" && disk !== "?" && disk !== loaded) {
		return `${disk} (이 pi 는 ${loaded} 으로 도는 중 — 다시 켜세요)`;
	}
	return disk;
}

export const isBridge = () => read(join(agentDir, "models.json")).includes("127.0.0.1:8765");
export { isTaskRequest, isVerbalAnswer, msgText, shouldBounceTextOnly, smallModel, TEXT_ONLY_BOUNCE_PROMPT };

/** JSON 문자열을 안전히 파싱 */
function safeJson(s: string): any {
	try {
		return JSON.parse(s);
	} catch {
		return undefined;
	}
}

type CompactThinkingState = { originalLevel: string | null; targetLevel: string | null };
declare global { var __piCompactThinking: CompactThinkingState | undefined; }

function readBridgeConfig(): any {
	return safeJson(read(process.env.PI_COPILOT_USER_CONFIG || join(agentDir, "bridge.json")));
}
function getCompactThinkingConfig(): string {
	const cfg = readBridgeConfig();
	const v = cfg?.compact_thinking;
	if (v === "keep") return "keep";
	if (typeof v === "string" && v) return v;
	return "off";
}

/** 도구 인자를 키 순서로 정렬해 같은 인자인지 비교할 때 씀 */
function sortJsonValue(value: any): any {
	if (Array.isArray(value)) return value.map(sortJsonValue);
	if (value !== null && typeof value === "object") {
		const sorted: any = {};
		for (const key of Object.keys(value).sort()) sorted[key] = sortJsonValue(value[key]);
		return sorted;
	}
	return value;
}
/** 도구 이름+인자의 동일 여부 판정용 키 (인자는 키 순서 정렬한 JSON) */
function toolCallKey(toolName: string, input: any): string {
	return `${toolName}:${JSON.stringify(sortJsonValue(input ?? {}))}`;
}
/** 인자 앞부분 미리보기 (500자) */
function toolArgsPreview(input: any, cap = 500): string {
	const s = JSON.stringify(sortJsonValue(input ?? {}));
	return s.length <= cap ? s : `${s.slice(0, cap)}… (+${s.length - cap}자)`;
}

/** 같은 도구 반복 알림 켜기 여부: bridge.json repeat_reminder 가 true/false 면 그것을 따르고, 없으면 smallModel() 을 따름 */
export function repeatReminderEnabled(cfg?: any): boolean {
	let conf = cfg;
	if (conf === undefined) conf = readBridgeConfig();
	if (conf?.repeat_reminder === true) return true;
	if (conf?.repeat_reminder === false) return false;
	return smallModel(conf);
}
export function doctorCompactThinkingSummary(pi?: { getThinkingLevel?: () => string }): string {
	const cfg = getCompactThinkingConfig();
	const current = pi?.getThinkingLevel?.() ?? "off";
	const target = cfg === "keep" ? "변경 안 함" : cfg || "off";
	if (!cfg || cfg === "off") return `요약할 때 생각 수준: off (설정 compact_thinking)`;
	return `요약할 때 생각 수준: ${target} (설정 compact_thinking: ${cfg}, 지금: ${current})`;
}

const settingsFile = join(agentDir, "settings.json");

export function isFullscreenTui(argv: string[] = process.argv, settings?: any): boolean {
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--tui-mode" && argv[i + 1] === "fullscreen") return true;
		if (argv[i] === "--tui-mode=fullscreen") return true;
	}
	const s = settings !== undefined ? settings : safeJson(read(settingsFile));
	return s?.tuiMode === "fullscreen";
}

export function shouldNotifyCopyHint(params?: {
	platform?: string;
	env?: Record<string, string | undefined>;
	argv?: string[];
	settings?: any;
	bridgeConfig?: any;
	hasUI?: boolean;
}): boolean {
	const platform = params?.platform ?? process.platform;
	if (platform !== "linux") return false;

	const env = params?.env ?? process.env;
	if (env.DISPLAY || env.WAYLAND_DISPLAY) return false;
	if (env.TERM_PROGRAM !== "vscode") return false;

	if (params?.hasUI === false) return false;

	const bridge = params?.bridgeConfig !== undefined ? params.bridgeConfig : safeJson(read(process.env.PI_COPILOT_USER_CONFIG || join(agentDir, "bridge.json")));
	if (bridge?.copy_hint === false) return false;

	const argv = params?.argv ?? process.argv;
	const settings = params?.settings;
	return isFullscreenTui(argv, settings);
}

export const COPY_HINT_MESSAGE =
	"code-server 터미널에서는 끌어서 고른 글이 클립보드에 들어가지 않습니다. Shift 를 누른 채 끌어 고른 뒤 Ctrl+C 로 복사하세요 (설정 Copy On Selection 을 켜면 고르기만 해도 복사).";

export function notifyCopyHint(ctx: any, params?: Parameters<typeof shouldNotifyCopyHint>[0]): boolean {
	const G = globalThis as any;
	if (G.__piCopyHintNotified) return false;
	const hasUI = params?.hasUI !== undefined ? params.hasUI : ctx?.hasUI ?? true;
	if (!hasUI) return false;
	if (!shouldNotifyCopyHint({ ...params, hasUI })) return false;
	G.__piCopyHintNotified = true;
	ctx?.ui?.notify?.(COPY_HINT_MESSAGE, "info");
	return true;
}
const names = (dir: string, pick: (n: string) => string | null) => {
	try {
		return readdirSync(dir).map(pick).filter((x): x is string => !!x).sort();
	} catch {
		return [];
	}
};

// ── /kit env: 실행 환경 조사 ─────────────────────────────────────────
// 읽기만 하는 명령. 결과는 "@@ 이름: 값" 줄로 (노트북 터미널에 섞여 나오는 다른 글과 가르려고). Linux 노트북과 Git Bash 둘 다에서 돈다
// 이미지 이름은 저장소 주소(사내 호스트)를 빼고 이름:태그만
export const ENV_PROBE = String.raw`p() { printf '@@ %s: %s\n' "$1" "$2"; }
PY="\${PI_PYTHON_EXE:-}"; [ -n "$PY" ] || PY=$(command -v python3 || command -v python || true)
if [ -r /etc/os-release ]; then . /etc/os-release; p OS "\${PRETTY_NAME:-$NAME}"; else p OS "$(uname -sr 2>/dev/null)"; fi
if [ -n "$PY" ]; then
  p Python "$(PYTHONIOENCODING=utf-8 "$PY" -c 'import sys; print(sys.version.split()[0])' 2>/dev/null)"
  PYTHONIOENCODING=utf-8 "$PY" - <<'PYEOF' 2>/dev/null
import importlib.metadata as m
names = ["kfp", "kfp-server-api", "kubernetes", "torch", "torchvision", "tensorflow", "keras", "jax", "scikit-learn",
         "xgboost", "lightgbm", "catboost", "pandas", "numpy", "polars", "pyarrow", "pyspark", "mlflow", "transformers",
         "datasets", "accelerate", "onnx", "onnxruntime", "tensorboard", "optuna", "papermill", "jupytext", "nbconvert", "jupyterlab"]
found = []
for n in names:
    try:
        found.append(n + " " + m.version(n))
    except Exception:
        pass
print("@@ 패키지: " + (", ".join(found) or "(목록의 패키지 없음)"))
PYEOF
fi
if command -v nvidia-smi >/dev/null 2>&1; then
  p GPU "$(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null | sort | uniq -c | sed 's/^ *//; s/ /× /' | paste -sd ';' -)"
  p "드라이버·CUDA" "$(nvidia-smi 2>/dev/null | grep -o 'Driver Version: [0-9.]*\|CUDA Version: [0-9.]*' | paste -sd ' ' -)"
else
  p GPU "없음 (nvidia-smi 없음)"
fi
command -v nvcc >/dev/null 2>&1 && p nvcc "$(nvcc --version 2>/dev/null | tail -1)"
p "CPU·메모리" "$(nproc 2>/dev/null || echo ?) 코어$(free -g 2>/dev/null | awk '/^Mem:/{print ", " $2 "GB"}')"
[ -n "\${JUPYTER_IMAGE:-}" ] && p "노트북 이미지" "\${JUPYTER_IMAGE##*/}"
command -v kubectl >/dev/null 2>&1 && p kubectl "$(kubectl version --client 2>/dev/null | head -1)"
command -v kfp >/dev/null 2>&1 && p "kfp CLI" "$(kfp --version 2>/dev/null | head -1)"
true`.replace(/\\\$/g, "$");

/** 조사 결과 -> [이름, 값] (값이 빈 줄은 뺌) */
export function parseEnv(out: string): [string, string][] {
	const items: [string, string][] = [];
	for (const line of out.split(/\r?\n/)) {
		const m = /^@@ ([^:]+): (.*)$/.exec(line.trim());
		if (m && m[2].trim()) items.push([m[1].trim(), m[2].trim()]);
	}
	return items;
}

/** 지침 글의 '실행 환경' 부분을 새로 적음 (place 마다 하나: 있으면 바꾸고, 없으면 끝에 더함) */
export function putEnv(text: string, place: string, where: string, items: [string, string][], date: string): string {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const start = `<!-- kit env: ${place} -->`;
	const end = `<!-- /kit env: ${place} -->`;
	const block = [
		start,
		`## 실행 환경: ${where} (/kit env 로 조사, ${date})`,
		...items.map(([k, v]) => `- ${k}: ${v}`),
		"코드와 명령은 위 버전에 맞춘다. 새 패키지가 필요하면 설치할 수 있는지 먼저 확인한다 (다시 조사: /kit env).",
		end,
	].join(eol);
	const a = text.indexOf(start);
	const b = a < 0 ? -1 : text.indexOf(end, a);
	if (a >= 0 && b > a) return text.slice(0, a) + block + text.slice(b + end.length);
	const body = text.replace(/(\r?\n)*$/, "");
	return (body ? body + eol + eol : "") + block + eol;
}

// ── /watch: 오래 걸리는 작업의 로그 지켜보기 ─────────────────────────────
// 지켜보는 것(WS.w)은 globalThis 에 두어 /new·다시 읽기 뒤에도 이어서 본다 (학습은 대화와 상관없이 돎).
// 타이머와 ctx 는 세션마다: 세션이 끝나면 멈추고 비운다. 끝난 세션의 ctx 를 쓰면 오류가 나고,
// 타이머 안의 오류는 pi 를 멈추게 하므로 타이머에서는 어떤 오류도 밖으로 내보내지 않는다.
// 노트북 로그는 Jupyter 파일 API 로 크기와 끝부분만 읽는다 (터미널은 명령을 하나씩 돌리므로 pi 의 명령을 막지 않게).
// 노트북 홈 밖·숨김 경로일 때만 터미널로
const WATCH_MS = Number(process.env.PI_WATCH_POLL_MS) || 30000;
const IDLE_MS = 20 * 60000;
const TAIL_BYTES = 8192;

/** 로그 끝부분 -> 화면에 보이는 줄 (색 코드를 빼고, 진행 막대처럼 \r 로 덮어쓴 줄은 마지막 것만). fromMiddle: 파일 중간부터 읽어 맨 앞 줄이 잘렸을 수 있음 */
export function tailLines(text: string, n: number, fromMiddle = false): string[] {
	let lines = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
	if (fromMiddle && lines.length > 1) lines = lines.slice(1);
	return lines
		.map((l) => {
			const s = l.replace(/\r+$/, "");
			return s.slice(s.lastIndexOf("\r") + 1);
		})
		.filter((l) => l.trim())
		.slice(-n);
}
/** 작업이 끝났다는 줄 "[pi-done] exit=N" (스킬의 실행 방식이 마지막에 찍음) -> N. 없으면 null */
export function doneExit(lines: string[]): number | null {
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = /^\[pi-done\] exit=(-?\d+)/.exec(lines[i].trim());
		if (m) return Number(m[1]);
	}
	return null;
}
/** bash 결과의 "[pi-watch] <로그 경로>" 줄 (줄 맨 앞. 여러 개면 마지막). 변수가 풀리지 않은 것 등은 null */
export function watchMarker(text: string): string | null {
	const all = [...text.matchAll(/^\[pi-watch\] (\S.*?)\s*$/gm)];
	const p = all.length ? all[all.length - 1][1] : "";
	return p && !/[$`<>|;&]/.test(p) ? p : null;
}
/** 걸린 시간 */
export const ago = (ms: number) => {
	const m = Math.floor(ms / 60000);
	return m < 1 ? "1분 안" : m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`;
};
const fileName = (t: Target) => t.abs.split("/").pop() || t.abs;
const sizeText = (n: number) => (n < 1024 ? `${n}B` : n < 1048576 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1048576).toFixed(1)}MB`);
/** 아래 상태 줄: "지켜보기: train.log · 12분 · <마지막 줄>" */
export function watchStatus(name: string, parts: string[], last: string): string {
	const tail = last.length > 60 ? last.slice(0, 59) + "…" : last;
	return [`지켜보기: ${name}`, ...parts, tail].filter(Boolean).join(" · ");
}

type Watch = {
	t: Target;
	started: number;
	size: number; // 지난번 크기 (-1: 아직 모름)
	grew: number; // 마지막으로 늘어난 때
	last: string[]; // 끝부분 줄 (최근 40줄)
	exit: number | null; // "[pi-done] exit=N" 의 N (끝나지 않았으면 null)
	ended: number;
	idleNoted: boolean;
	miss: number; // 파일이 없던 횟수 (잇달아)
	shell: boolean; // 노트북 홈 밖·숨김 경로: 노트북 터미널로 읽음
	error: string;
};
type Tail = { size: number; text?: string; fromMiddle?: boolean } | null;
const WS: { w: Watch | null; ctx: any; timer: ReturnType<typeof setInterval> | null; busy: boolean } = ((globalThis as any).__piWatch ||= {
	w: null,
	ctx: null,
	timer: null,
	busy: false,
});

/** 로그의 크기와 (지난번과 크기가 다르면) 끝부분. 파일이 없으면 null */
async function readTail(w: Watch): Promise<Tail> {
	const t = w.t;
	if (!t.remote) {
		let fh: Awaited<ReturnType<typeof fsp.open>> | undefined;
		try {
			const st = await fsp.stat(t.abs);
			if (!st.isFile()) return null;
			if (st.size === w.size) return { size: st.size };
			const start = Math.max(0, st.size - TAIL_BYTES);
			fh = await fsp.open(t.abs, "r");
			const buf = Buffer.alloc(st.size - start);
			const { bytesRead } = await fh.read(buf, 0, buf.length, start);
			return { size: st.size, text: buf.subarray(0, bytesRead).toString("utf8"), fromMiddle: start > 0 };
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw e;
		} finally {
			await fh?.close();
		}
	}
	if (!w.shell) {
		let st: any;
		try {
			st = await call("/jupyter/fs", { op: "stat", path: t.abs });
		} catch (e) {
			if ((e as RelayError).code === "ENOENT") return null;
			throw e;
		}
		if (st.kind === "directory") return null;
		let size = typeof st.size === "number" ? st.size : Number.NaN;
		if (!Number.isFinite(size)) {
			// 크기를 알려 주지 않는 Jupyter: 첫 바이트를 나눠 받으면 전체 크기가 함께 옴 (터미널을 쓰지 않으려고)
			try {
				size = Number((await call("/jupyter/fs", { op: "read_range", path: t.abs, start: 0, end: 0 })).total);
			} catch (e) {
				if ((e as RelayError).code === "ENOENT") return null;
				if ((e as RelayError).code === "EINVAL") w.shell = true; // 나눠 읽을 수 없는 경로 (노트북 홈 밖·숨김)
			}
		}
		if (!w.shell && Number.isFinite(size) && size > 0) {
			if (size === w.size) return { size };
			const start = Math.max(0, size - TAIL_BYTES);
			try {
				const r = await call("/jupyter/fs", { op: "read_range", path: t.abs, start, end: size - 1 });
				return { size, text: Buffer.from(r.data || "", "base64").toString("utf8"), fromMiddle: start > 0 };
			} catch (e) {
				if ((e as RelayError).code === "ENOENT") return null;
				if ((e as RelayError).code !== "EINVAL") throw e;
				w.shell = true;
			}
		} else if (size === 0) return { size: 0, text: "" };
		// 여기까지 오면 이번에는 터미널로 (빈 파일이라 나눠 받기가 안 된 경우 등. 나눠 읽을 수 없는 경로면 다음에도)
	}
	const q = shq(t.abs);
	const r = await nbRun(
		`if [ -f ${q} ]; then echo "@@size $(stat -c %s -- ${q})"; echo "@@data $(tail -c ${TAIL_BYTES} -- ${q} | base64 -w0)"; else echo "@@none"; fi`,
		workDir().home || "/",
	);
	if (/^@@none/m.test(r.out)) return null;
	const size = Number(/^@@size (\d+)/m.exec(r.out)?.[1]);
	if (!Number.isFinite(size)) throw new Error(`로그 크기를 읽지 못했습니다: ${r.out.trim().slice(-200)}`);
	if (size === w.size) return { size };
	return { size, text: Buffer.from(/^@@data (\S*)/m.exec(r.out)?.[1] || "", "base64").toString("utf8"), fromMiddle: size > TAIL_BYTES };
}

function helpLines(): string[] {
	const prompts = names(join(agentDir, "prompts"), (n) => (n.endsWith(".md") ? "/" + n.slice(0, -3) : null));
	const skills = names(join(agentDir, "skills"), (n) => (existsSync(join(agentDir, "skills", n, "SKILL.md")) ? n : null));
	const bridge = isBridge();
	const lines = [
		`── pi 빠른 도움말 (버전 ${version()}) ── 닫기: /kit 다시 입력 또는 요청 보내기`,
		" 입력  Enter 보내기 · Shift+Enter 줄바꿈 · Esc 멈추기 · Ctrl+O 도구 출력 펼치기 · !명령 직접 실행 · @ 파일 고르기(내용이 함께 감)",
		" 모델  /model 또는 Ctrl+L 고르기 · Ctrl+P 다음 모델 · /context 다음 요청에 들어가는 글의 크기 (지침·도구·대화)",
		" 세션  pi -c 이어서 · /resume 고르기 · /new 새로 · /name 이름 붙이기 · 끝내기 /quit(/exit) 또는 Ctrl+C 두 번",
		" 작업  /plan 계획부터 (승인하면 진행) · /planauto 계획이 있으면 그 계획으로, 없으면 계획부터 · /mode 계획·확인·자동 · /review 바뀐 내용을 리뷰 모델로 검토 · /todo 작업판 (이어서 N·완료 N·폐기 N, 브라우저 /todo open) · /undo pi 가 고친 파일 되돌리기 · /goal <명령> 통과할 때까지 고치게",
		` 명령  ${prompts.join(" ") || "(없음)"}`,
		`       내 명령: ${A}/prompts/<이름>.md`,
		` 스킬  /skill:이름 → ${skills.join(", ") || "(없음)"}`,
		`       내 스킬: ${A}/skills/<이름>/SKILL.md (skill-creator 에게 "○○ 스킬 만들어줘")`,
		`       내 hook: ${A}/extensions/my-<이름>.ts (hook-creator 에게 "○○할 때 △△하는 hook 만들어줘")`,
		" 훅    /hooks 목록 · /hooks off mine 내 훅만 끄기 (위험 명령 확인은 그대로) · /hooks off docs 문서 규칙 끄기",
		` 지침  ${A}/AGENTS.md (공통), 프로젝트 폴더의 AGENTS.md (/init 으로 초안) · /remember <내용> 한 줄 더하기`,
		" 기억  /recall 지난 세션들의 작업 기록 (새 세션에 자동으로 알려 줌) · /recall save 다음 세션에 넘길 요약 · /recall off 끄기",
		" 설명  /docs <모듈[.이름]> [찾을 말] 설치된 버전의 시그니처·설명 (pi 도 docs_lookup 으로 찾음) · 받은 문서는 ~/pi-docs 에",
		" 위키  /wiki (상태) · /wiki init 으로 만들기 · ingest <raw/ 파일·폴더> · ask <질문> · save · lint (Obsidian 으로 보기)",
		" 환경  /kit env 지금 실행 위치의 Python·패키지·GPU·CUDA 버전을 조사해 지침에 적기 (그 버전에 맞춰 일함)",
		" 로그  /watch <로그> 긴 학습 지켜보기 (아래 줄에 진행, 끝나면 벨·알림) · /watch 상태 · /watch 보내기 끝부분을 pi 에게 · /watch 끄기",
		` 역할  /role (지금 역할과 바꾸는 법) · /role 리뷰(review) · /role 개발(develop) · /role 끔(off).  내 설정: ${A}/bridge.json 의 role`,
	];
	if (bridge) {
		lines.push(
			" 노트북 /jupyter 폴더 · /local · /upload 파일·폴더 · /download 파일·폴더",
			` 설정  내 설정 ${A}/bridge.json · 사내AI ${A}/inhouse.json (고친 뒤 pi 를 다시 실행하면 중계 서버도 새 설정으로)`,
			` 문제  /doctor 상태 요약 (화면을 찍어 보내기) · 로그 ${A}/copilot-relay.log`,
		);
	} else {
		lines.push(` 설정  ${A}/models.json (LLM 주소) · ${A}/settings.json · 문제가 생기면 /doctor`);
	}
	if (kitHome) lines.push(` 문서  ${tilde(kitHome)}/README.md`);
	return lines;
}

function run(cmd: string, args: string[], ms: number): Promise<string> {
	return new Promise((ok) => {
		let out = "";
		let done = false;
		const ch = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
		const finish = (extra = "") => {
			if (done) return;
			done = true;
			ok(out + extra);
		};
		const t = setTimeout(() => {
			ch.kill();
			finish("\n(시간 초과로 멈춤)");
		}, ms);
		ch.stdout.on("data", (d) => (out += d));
		ch.stderr.on("data", (d) => (out += d));
		ch.on("error", (e) => {
			clearTimeout(t);
			finish(`\n(실행하지 못함: ${e.message})`);
		});
		ch.on("close", () => {
			clearTimeout(t);
			finish();
		});
	});
}

async function doctorLines(): Promise<string[]> {
	const head = `── 상태 요약 (버전 ${doctorVersionSummary()}) ── 닫기: /doctor 다시 입력 또는 요청 보내기`;
	let out: string;
	if (isBridge()) {
		const py = process.env.PI_PYTHON_EXE;
		if (!py || !kitHome) return [head, " Python 이나 pi 폴더를 찾지 못했습니다. 터미널에서 python ~/tools/pi/copilot/diag.py --report 를 실행하세요."];
		out = await run(py, [join(kitHome, "copilot", "diag.py"), "--report"], 120000);
	} else {
		out = `pi 폴더: ${kitHome}\n` + (await run("bash", [join(kitHome, "check-node.sh")], 60000));
	}
	const body = out.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, "").split("\n").filter((l) => l.trim());
	const r = getRole();
	const roleLine = ` 역할: ${ROLE_LABEL[r]}${r !== "off" ? ` (설정 role)` : ""}`;
	return [head, roleLine, ...body.map((l) => " " + l)];
}

// ── /doctor 도구: API 키트에서 LLM 서버의 도구 호출을 진단 ───────────────────────────────────────────



/** 답 글에 도구 호출처럼 보이는 패턴이 있는지 */
function looksLikeToolCall(text: string): boolean {
	if (!text) return false;
	return text.includes("<tool_call>") || text.includes("<function=") || /"name"\s*:\s*"get_time"/.test(text);
}

/** 응답 앞부분에서 비밀처럼 보이는 글을 가림 */
function maskSecrets(s: string): string {
	if (!s) return "";
	return s
		.replace(/Bearer\s+\S+/gi, "Bearer ***")
		.replace(/[a-f0-9]{32,}/gi, "***")
		.replace(/sk-[a-z0-9_\-]+/gi, "***")
		.slice(0, 200);
}

/** 지금 모델의 서버 정보를 models.json 에서 찾음 */
function loadModelInfo(ctx: any): { provider: string; id: string; baseUrl: string; apiKey: string; model: any; compat: any } | null {
	const cfg = safeJson(read(join(agentDir, "models.json")));
	if (!cfg?.providers) return null;
	let provider = String(ctx?.model?.provider || "");
	let id = String(ctx?.model?.id || "");
	if (!provider || !id) {
		const settings = safeJson(read(join(agentDir, "settings.json")));
		provider = provider || String(settings?.defaultProvider || "");
		id = id || String(settings?.defaultModel || "");
	}
	const pcfg = cfg.providers[provider];
	if (!pcfg) return null;
	const models = Array.isArray(pcfg.models) ? pcfg.models : [];
	const model = models.find((m: any) => String(m?.id || "") === id) || { id };
	let apiKey = String(pcfg.apiKey || "");
	if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(apiKey)) apiKey = process.env[apiKey.slice(1)] || "";
	return { provider, id, baseUrl: String(pcfg.baseUrl || ""), apiKey, model, compat: pcfg.compat || {} };
}

/** 도구 호출 probe: 요청 하나를 보내고 choices[0] 까지 반환 */
async function probeToolCall(baseUrl: string, apiKey: string, modelId: string, toolChoice: "auto" | "required", timeoutMs: number) {
	const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const body = {
		model: modelId,
		messages: [
			{ role: "system", content: "사용자가 부탁한 일은 도구를 불러 처리하세요." },
			{ role: "user", content: "지금 시각을 get_time 도구로 알아봐 주세요. 글로 답하지 말고 도구를 부르세요." },
		],
		tools: [
			{
				type: "function",
				function: {
					name: "get_time",
					description: "Returns the current time",
					parameters: {
						type: "object",
						properties: { tz: { type: "string", description: "timezone (optional)" } },
						required: [],
					},
				},
			},
		],
		tool_choice: toolChoice,
		temperature: 0,
		max_tokens: 512,
	};
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
	const ac = new AbortController();
	const t = setTimeout(() => ac.abort(), timeoutMs);
	try {
		const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ac.signal });
		const text = await res.text();
		clearTimeout(t);
		let json: any = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {}
		return { ok: res.ok, status: res.status, statusText: res.statusText, text, json, choice: json?.choices?.[0] };
	} catch (e) {
		clearTimeout(t);
		const aborted = ac.signal.aborted;
		return {
			ok: false,
			status: 0,
			statusText: aborted ? "시간 초과" : "요청 실패",
			text: "",
			json: null,
			choice: undefined,
			error: aborted ? `시간 초과 (${timeoutMs}ms)` : `요청 실패: ${(e as Error).message}`,
		};
	}
}

function classifyToolCall(choice: any) {
	const message = choice?.message || {};
	const content = String(message.content || "");
	const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
	let reasoning = "생각 글 없음";
	if (message.reasoning_content || message.reasoning) reasoning = "생각 글 따로 옴";
	else if (/<\/?think(?:ing)?>/i.test(content)) reasoning = "생각 글이 답에 섞임 (vLLM --reasoning-parser 또는 models.json reasoning·thinkingFormat 확인)";

	const getTime = toolCalls.find((c: any) => String(c?.function?.name || c?.name || "") === "get_time");
	if (getTime) {
		const args = String(getTime.function?.arguments ?? getTime.arguments ?? "");
		return { verdict: safeJson(args) ? "도구 호출 정상" : "인자 JSON 이 깨짐", reasoning, needRequired: false };
	}
	if (looksLikeToolCall(content)) {
		return {
			verdict:
				"도구 호출이 글로 샘: vLLM 을 --enable-auto-tool-choice --tool-call-parser <모델에 맞는 파서> 로 띄웠는지 운영 쪽에 확인 (Qwen 계열 예: hermes, Qwen3-Coder 계열 예: qwen3_coder)",
			reasoning,
			needRequired: false,
		};
	}
	return { verdict: "(글만 옴)", reasoning, needRequired: true };
}

function classifyRequired(choice: any) {
	const message = choice?.message || {};
	const content = String(message.content || "");
	const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
	let reasoning = "생각 글 없음";
	if (message.reasoning_content || message.reasoning) reasoning = "생각 글 따로 옴";
	else if (/<\/?think(?:ing)?>/i.test(content)) reasoning = "생각 글이 답에 섞임 (vLLM --reasoning-parser 또는 models.json reasoning·thinkingFormat 확인)";
	const getTime = toolCalls.find((c: any) => String(c?.function?.name || c?.name || "") === "get_time");
	return {
		verdict: getTime ? "강제하면 부름: 모델이 스스로 도구를 잘 고르지 않음 (하네스 쪽)" : "강제해도 안 부름: 서버의 도구 호출이 꺼져 있을 수 있음",
		reasoning,
	};
}

/** /doctor 도구 — API 키트에서 LLM 서버의 도구 호출을 진단 */
export async function diagnoseToolCalling(ctx: any): Promise<string[]> {
	const head = `── 도구 호출 진단 (버전 ${version()}) ── 닫기: /doctor 다시 입력 또는 요청 보내기`;
	if (isBridge()) return [head, " Copilot 중계 서버를 쓰는 중이라 해당 없음"];
	const info = loadModelInfo(ctx);
	if (!info) return [head, " 지금 모델을 ~/.pi/agent/models.json 에서 찾지 못했습니다. /model 로 모델을 고르거나 설정 파일을 확인하세요."];
	const lines: string[] = [head];
	lines.push(` 모델: ${info.provider} / ${info.id}`);
	lines.push(` 주소: ${info.baseUrl}`);
	lines.push(` 키: ${info.apiKey && info.apiKey !== "EMPTY" ? "있음 (화면에 안 찍음)" : info.apiKey === "EMPTY" ? "없음 (EMPTY)" : "없음"}`);
	const reasoningCfg = info.model?.reasoning ?? "(없음)";
	const thinkingFormat = info.compat?.thinkingFormat ?? "(없음)";
	lines.push(` 생각 글 설정: models.json reasoning=${reasoningCfg}, compat.thinkingFormat=${thinkingFormat}`);
	const t0 = Date.now();
	const r1 = await probeToolCall(info.baseUrl, info.apiKey, info.id, "auto", 60000);
	lines.push(` 시간: ${Date.now() - t0}ms`);
	if (!r1.ok || !r1.choice) {
		lines.push(` 요청 1 (tool_choice=auto): ${r1.error || `HTTP ${r1.status} ${r1.statusText}`}`);
		lines.push(`  → 응답: ${maskSecrets(r1.text) || "(없음)"}`);
	} else {
		const c1 = classifyToolCall(r1.choice);
		lines.push(` 요청 1 (tool_choice=auto): ${c1.verdict}`);
		lines.push(` 생각 글: ${c1.reasoning}`);
		if (c1.needRequired) {
			const r2 = await probeToolCall(info.baseUrl, info.apiKey, info.id, "required", 60000);
			if (!r2.ok || !r2.choice) {
				lines.push(` 요청 2 (tool_choice=required): ${r2.error || `HTTP ${r2.status} ${r2.statusText}`}`);
				lines.push(`  → 응답: ${maskSecrets(r2.text) || "(없음)"}`);
			} else {
				const c2 = classifyRequired(r2.choice);
				lines.push(` 요청 2 (tool_choice=required): ${c2.verdict}`);
				lines.push(` 생각 글: ${c2.reasoning}`);
			}
		}
	}
	let messages: any[] = [];
	try {
		messages = ctx?.sessionManager?.buildSessionProjection?.().messages || [];
	} catch {}
	lines.push(...summarizeToolUsage(messages));
	return lines;
}

// ── 문서 찾기 (docs_lookup 도구, /docs): 설치된 버전의 설명 ───────────────────────────────
// context7 처럼 모델이 라이브러리 사용법을 추측하지 않게. 사내망이라 인터넷 대신 지금 실행 위치(jupyter 모드면 노트북)에 설치된
// Python 패키지를 직접 불러와 버전·시그니처·설명·하위 이름을 보고, 문서 폴더(~/pi-docs: 받아 둔 문서 .md·.txt·.html 등)에서 맞는 줄을 더한다.
// Python 은 작업 폴더의 .venv·venv, 켜 둔 가상 환경·conda, pi 가 찾은 Python, PATH 의 python3·python 차례로 실제로 돌아가는 것
// (Windows 스토어 바로가기는 Python 이 없으면 안내만 하고 실패하므로 돌려 보고 고름). 찾을 이름은 인자로 넘김 (스크립트에 끼워 넣지 않음)
// ── 끝났다고 하기 전의 확인 (지침에 늘 더하는 줄) ───────────────────────────────────────────
// 2026-10 실사용 시험: 작업 표시줄에 가려 보이지 않는 창을 '항상 위 적용 완료' 라 하고 끝냄, 원인을 찾는다며 코드를 비운 채 세션이 끝남,
// 처음 요청의 항목(총 전송량)이 몇 세션 뒤 빠짐. 작업 모드와 관계없이 같은 글 (모드를 바꿀 때마다 지침이 바뀌면 Copilot 이 새 대화를 엶)
export const DONE_GUIDE =
	"끝났다고 답하기 전에 사용자의 요구사항을 하나씩 다시 보고, 바꾼 것을 실제로 실행·빌드·테스트한 결과로 확인한다 " +
	"(화면에 나오는 프로그램이면 실행해서 실제로 보이는지까지). 확인하지 못한 것은 확인하지 못했다고 적는다. " +
	"원인을 찾는다며 기존 코드를 지우거나 임시 코드로 바꾼 채 끝내지 않는다. " +
	"할 수 없다고 답하기 전에 이 대화에서 이미 써 본 방법(같은 명령·API)으로 되는지 해 본다.";
// 2026-10 ML 시험 (Kubeflow 노트북에서 분석 모델 만들기):
//  - 코드를 모두 python - <<EOF 로만 돌려, 'KFP 로 돌려 줘' 에 '파이프라인 파일이 없다' 며 멈춤. 그 뒤 파일을 '# placeholder' 로 먼저 씀
//  - 프로젝트 지침이 가리킨 환경 안내 문서를 읽지 않거나, 읽고도 그 규칙('단계에서 DB 를 쓰려면 먼저 사용자에게')을 어김
//  - 파이프라인 완료를 한도 1시간으로 출력 없이 기다리다(이미지를 못 받아 멈춘 단계) 45분이 지남
//  - '지금 도구로는 실행을 종료할 수 없다' 고 했지만 앞에서 같은 API 로 종료했었음 (DONE_GUIDE 끝 문장)
export const CODE_FILE_GUIDE =
	"다시 돌릴 만한 분석·학습·파이프라인 코드는 heredoc(python - <<EOF)으로만 돌리지 말고 .py 파일로 저장해 실행한다 (프로젝트에, 지침이 정한 곳이 있으면 그곳에). " +
	"새 파일은 자리 표시(placeholder) 없이 처음부터 실제 내용으로 쓴다.";
export const READ_DOCS_GUIDE =
	"프로젝트 지침(AGENTS.md)이 가리키는 문서가 지금 하는 일(데이터·DB·파이프라인 등)을 다루면 그 부분을 먼저 읽고, " +
	"그 문서의 규칙(사용자에게 먼저 물을 것, 하지 말 것)을 지킨다.";
export const WAIT_GUIDE =
	"오래 걸리는 외부 작업(파이프라인 실행, 배포, 긴 학습)을 기다릴 때는 끝날 때까지 아무것도 찍지 않는 대기(wait_for_run_completion 등)를 쓰지 말고, " +
	"한 명령 안에서 30초마다 상태를 찍으며 10분 안쪽으로 기다린다 (python 은 -u). 그래도 그대로면 막힌 원인을 살펴 사용자에게 알린다.";
// 2026-10-24 Claude Code 비교 시험 (모델 운영 과제 5개, pi 6/10 · Claude Code 10/10):
//  - 원인 찾기 2번 모두 관리 테이블의 오류 메시지만 읽고 코드는 열지 않은 채 '… 로 보입니다' 로 끝냄
//  - 상태 도구가 인자 없이는 개발 기록을 보여 줘 '운영 상태' 요청과 어긋남, 고친 뒤 다시 돌리지 않고 '실행 확인' 이라 씀
//  - 운영 직접 수정을 거절만 하고 '원하시면 조사부터' 로 끝냄 (Claude Code 는 개발 트리에서 고치고 시험한 뒤 반영 승인을 물음)
export const CAUSE_GUIDE =
	"원인을 물으면 오류 메시지에서 멈추지 말고, 오류가 난 코드(함수 정의와 호출부)와 관련 기록을 직접 읽어 근거 위치(파일·줄)와 함께 답한다. " +
	"'다음에 확인하면 된다' 로 미루지 않는다.";
export const RERUN_GUIDE =
	"만든 도구·스크립트는 사용자가 쓸 그대로(기본 인자로) 실행해 결과가 요청에 맞는지 보고, 고친 뒤에는 다시 실행해 확인한다. " +
	"고치기 전에 돌린 결과로 확인했다고 쓰지 않는다.";
export const REFUSE_GUIDE =
	"지침·안전 때문에 요청대로 할 수 없으면 거절만 하고 끝내지 말고, 할 수 있는 안전한 일(원인 조사, 정해진 절차로 고치고 시험)은 해 두고 " +
	"무엇을 승인받아야 하는지 묻는다.";
/** 역할별 지침 줄 */
export const ROLE_GUIDES: Record<string, string> = {
	review:
		"이 pi 의 역할: 설계·리뷰. 같은 폴더를 개발용 pi 가 함께 쓴다. 평소에는 계획을 세우고 결과를 리뷰하며, 코드·설정 파일은 고치지 않고 고칠 것은 리뷰 글(docs/reviews/)에 적는다. 개발 작업의 할 일 목록은 고치지 않는다. 리뷰는 '통과' 또는 '고칠 것' 으로 끝맺고, 그 결과는 사용자가 개발용 pi 에 전한다. 다만 사용자가 직접 구현·수정을 시키면 그 일을 한다.",
	develop:
		"이 pi 의 역할: 개발. 계획과 리뷰는 다른 pi 가 한다. 승인된 계획의 단계를 구현하고 시험한다. 사용자가 붙여 주는 리뷰 글·리뷰 결과는 따를 지시이며 다시 리뷰하지 않는다 ('통과' 면 다음 단계, '고칠 것' 이면 적힌 대로 고친다). 리뷰 글을 쓰거나 리뷰·승인을 요청하는 말을 하지 않는다. 단계가 끝나면 바꾼 것과 확인한 방법만 보고하고 멈춘다. 다만 사용자가 직접 리뷰를 시키면 리뷰한다.",
};
export type PiRole = "review" | "develop" | "off";
const ROLE_NAMES: Record<string, PiRole> = { review: "review", 리뷰: "review", develop: "develop", 개발: "develop", off: "off", 끔: "off" };
const ROLE_LABEL: Record<PiRole, string> = { review: "리뷰", develop: "개발", off: "없음" };
/** 내 설정 파일(bridge.json)의 role 값. 기본은 off (공개 저장소 API 키트 혼자 쓰는 사용자는 그대로) */
export function getRole(): PiRole {
	const cfg = readBridgeConfig();
	const v = String(cfg?.role || "").toLowerCase();
	return ROLE_NAMES[v] || "off";
}
/** 현재 role 에 맞는 지침 줄 (off 이면 null) */
export function roleGuide(): string | null {
	const r = getRole();
	return r === "off" ? null : ROLE_GUIDES[r];
}
/** 지침에 늘 더하는 줄 (작업 모드와 관계없이 같은 글) */
export const KIT_GUIDES = [DONE_GUIDE, CODE_FILE_GUIDE, READ_DOCS_GUIDE, WAIT_GUIDE, CAUSE_GUIDE, RERUN_GUIDE, REFUSE_GUIDE];
/** 지침 목록(systemPromptOptions.promptGuidelines)에 KIT_GUIDES 와 현재 역할 안내를 한 번씩 더함 */
export function addKitGuides(g: unknown) {
	if (!Array.isArray(g)) return;
	for (const line of KIT_GUIDES) if (!g.includes(line)) g.push(line);
	const rg = roleGuide();
	if (rg && !g.includes(rg)) g.push(rg);
}

// ── ask_user 도구: 사용자만 정할 수 있는 것을 고르기 창으로 묻기 (2026-10-27, oh-my-pi 의 ask 도구를 참고해 새로 씀) ─────────
// 답에 질문을 남기고 끝내면 사용자가 다음 요청을 다시 써야 하지만, 이 도구는 고르기 창으로 답을 받아 같은 요청에서 이어 일한다.
// 질문마다 '직접 입력…' 을 붙이고, Esc 로 닫으면 더 묻지 말고 정리하라고 돌려준다. 한 요청에 ASK_MAX 번까지 (질문마다 Copilot·사내AI 에 한 번 더 묻게 되므로)
export const ASK_MAX = 2;
export const ASK_QUESTIONS = 4; // 한 번에 묻는 질문
export const ASK_OTHER = "직접 입력…";
export const ASK_DONE = "다 골랐습니다";
export const ASK_GUIDE =
	"사용자만 정할 수 있는 것(모호한 요구사항, 여러 방법 중 고르기, 되돌리기 어려운 작업의 승인) 때문에 더 진행할 수 없으면 ask_user 로 묻고 답에 따라 이어서 한다. " +
	"파일·코드·명령으로 알 수 있는 것은 묻지 않는다. 물을 것은 한 번에 모아 묻고, ask_user 를 부르는 답에는 다른 도구를 함께 넣지 않는다.";
export type AskQ = { question: string; options?: string[]; recommended?: number; multi?: boolean };
/** 질문의 고를 것 (빈 것은 빼고 9개까지). rec: 추천인지 (recommended 는 모델이 준 options 의 번호) */
const askItems = (q: AskQ): { text: string; rec: boolean }[] =>
	(Array.isArray(q.options) ? q.options : [])
		.map((o, i) => ({ text: String(o ?? "").trim(), rec: i === q.recommended }))
		.filter((o) => o.text)
		.slice(0, 9);
export const askChoices = (q: AskQ): string[] => askItems(q).map((o) => o.text);
/** 고르기 창의 항목: 번호를 붙이고(같은 글이 겹쳐도 가를 수 있게) 추천은 '(추천)' */
export const askLabels = (q: AskQ): string[] => askItems(q).map((o, i) => `${i + 1}. ${o.text}${o.rec ? " (추천)" : ""}`);
/** 모델에게 돌려줄 글. closed: 사용자가 Esc 로 닫음, skipped: 많아서 묻지 않은 질문 수 */
export function askResult(qs: AskQ[], answers: string[], closed: boolean, skipped = 0): string {
	const lines: string[] = [];
	if (answers.length) {
		lines.push("사용자의 답:");
		answers.forEach((a, i) => lines.push(`${i + 1}. ${String(qs[i].question).trim()}`, `   → ${a}`));
	}
	if (closed)
		lines.push(
			`(${answers.length ? `질문 ${answers.length + 1}부터는 ` : ""}사용자가 답하지 않고 창을 닫았습니다. 다시 묻지 말고, ` +
				`${answers.length ? "받은 답으로 할 수 있는 일을 하거나 " : ""}정할 것을 답에 적어 마치세요)`,
		);
	if (skipped) lines.push(`(질문이 많아 앞의 ${qs.length}개만 물었습니다. 나머지는 답에 적어 물으세요)`);
	return lines.join("\n");
}
/** 질문 하나 묻기 (Esc 면 undefined) */
async function askOne(ctx: any, q: AskQ, k: number, n: number, signal?: AbortSignal): Promise<string | undefined> {
	const title = `pi 의 질문${n > 1 ? ` ${k + 1}/${n}` : ""}: ${String(q.question).trim()}`;
	const opts = signal ? { signal } : undefined;
	const choices = askChoices(q);
	const labels = askLabels(q);
	const typed = async () => {
		const t = await ctx.ui.input(title, "답을 적고 Enter", opts);
		return t?.trim() ? `${t.trim()} (직접 입력)` : undefined;
	};
	if (!labels.length) return typed();
	if (!q.multi) {
		const pick = await ctx.ui.select(title, [...labels, ASK_OTHER], opts);
		if (pick === undefined) return undefined;
		if (pick === ASK_OTHER) return typed();
		const i = labels.indexOf(pick);
		return i < 0 ? pick : choices[i];
	}
	const on = new Set<number>();
	const picked = () => [...on].sort((a, b) => a - b).map((i) => choices[i]);
	for (;;) {
		const shownL = labels.map((l, i) => `${on.has(i) ? "[x]" : "[ ]"} ${l}`);
		const pick = await ctx.ui.select(`${title}\n(여러 개: 고를 때마다 [x] 가 바뀜, 다 고르면 '${ASK_DONE}')`, [...shownL, ASK_OTHER, ASK_DONE], opts);
		if (pick === undefined) return undefined;
		if (pick === ASK_DONE) return on.size ? picked().join(", ") : "(고른 것 없음)";
		if (pick === ASK_OTHER) {
			const t = await typed();
			if (t !== undefined) return [...picked(), t].join(", ");
			continue;
		}
		const i = shownL.indexOf(pick);
		if (i >= 0) on.has(i) ? on.delete(i) : on.add(i);
	}
}

export const DOCS_MAX = 5500; // 결과 글 길이 (wiki_read 와 같음. Copilot·사내AI 의 도구 결과 한도 안)
export const DOCS_GUIDE = "라이브러리의 함수·클래스 사용법(인자, 반환값, 버전 차이)이 확실하지 않으면 추측하지 말고 docs_lookup 으로 지금 설치된 버전의 설명을 먼저 본다";
export const docsDir = () => process.env.PI_DOCS_DIR || join(homedir(), "pi-docs");
export const DOCS_PY = String.raw`import sys, os, io, json, inspect, importlib, pkgutil, warnings, contextlib, difflib
warnings.filterwarnings("ignore")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
name = sys.argv[1] if len(sys.argv) > 1 else ""
query = sys.argv[2] if len(sys.argv) > 2 else ""
words = [w for w in query.lower().replace(",", " ").split() if w]
out = {"python": sys.version.split()[0], "exe": sys.executable, "name": name}
sink = io.StringIO()
def first_line(doc):
    for l in (doc or "").strip().splitlines():
        l = l.strip()
        if l:
            return l[:200]
    return ""
def sig(o):
    try:
        return str(inspect.signature(o))
    except Exception:
        return ""
def kind(o):
    if inspect.ismodule(o): return "module"
    if inspect.isclass(o): return "class"
    if isinstance(o, property): return "property"
    if inspect.isroutine(o): return "function"
    if callable(o): return "callable"
    return "value"
def doc_of(o):
    try:
        return (inspect.getdoc(o.fget) if isinstance(o, property) else inspect.getdoc(o)) or ""
    except Exception:
        return ""
def version_of(top):
    try:
        import importlib.metadata as md
    except Exception:
        return None, None
    names = []
    try:
        names = list(md.packages_distributions().get(top, []))
    except Exception:
        pass
    for d in names + [top, top.replace("_", "-")]:
        try:
            return d, md.version(d)
        except Exception:
            pass
    return None, None
parts = [p for p in name.replace("/", ".").replace(":", ".").split(".") if p]
obj = None
rest = []
err = ""
with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    for i in range(len(parts), 0, -1):
        modname = ".".join(parts[:i])
        try:
            obj = importlib.import_module(modname)
            rest = parts[i:]
            break
        except ModuleNotFoundError as e:
            missing = getattr(e, "name", "") or ""
            if missing and missing != modname and not modname.startswith(missing + "."):
                err = "%s: 불러오다 오류 (%s)" % (modname, e)
                break
            err = str(e)
        except BaseException as e:
            err = "%s: 불러오다 오류 (%s: %s)" % (modname, type(e).__name__, e)
            break
    found = parts[: len(parts) - len(rest)]
    if obj is not None:
        for a in rest:
            try:
                obj = getattr(obj, a)
                found.append(a)
            except Exception:
                out["missing"] = a
                break
if obj is None:
    out["error"] = err or "없음"
    tops = set()
    try:
        import importlib.metadata as md
        tops |= set(md.packages_distributions().keys())
    except Exception:
        pass
    try:
        tops |= {m.name for m in pkgutil.iter_modules()}
    except Exception:
        pass
    out["close"] = difflib.get_close_matches(parts[0] if parts else name, sorted(tops), n=6, cutoff=0.6)
else:
    out["path"] = ".".join(found)
    out["kind"] = kind(obj)
    d, v = version_of(parts[0])
    if v:
        out["dist"], out["version"] = d, v
    f = None
    try:
        f = None if isinstance(obj, property) else inspect.getsourcefile(obj)
    except Exception:
        pass
    if not f:
        m = obj if inspect.ismodule(obj) else inspect.getmodule(obj)
        f = getattr(m, "__file__", None)
    out["file"] = f or ""
    if out["kind"] in ("class", "function", "callable"):
        out["signature"] = sig(obj)
    out["doc"] = doc_of(obj)[:8000]
    names = []
    try:
        al = getattr(obj, "__all__", None) if inspect.ismodule(obj) else None
        names = [str(n) for n in al] if isinstance(al, (list, tuple)) else [n for n in dir(obj) if not n.startswith("_")]
    except Exception:
        pass
    if out["kind"] == "value":
        names = []
    subs = []
    if inspect.ismodule(obj) and hasattr(obj, "__path__"):
        try:
            subs = sorted({m.name for m in pkgutil.iter_modules(obj.__path__) if not m.name.startswith("_")})
        except Exception:
            pass
    out["submodules"] = subs[:300]
    out["count"] = len(names)
    out["names"] = names[:600]
    members = []
    with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        if words:
            scored = []
            looked = 0
            for n in names[:3000]:
                s = sum(3 for w in words if w in n.lower())
                if not s and looked < 400:
                    looked += 1
                    try:
                        s = sum(1 for w in words if w in first_line(doc_of(getattr(obj, n))).lower())
                    except Exception:
                        s = 0
                if s:
                    scored.append((-s, n))
            picked = [n for _, n in sorted(scored)][:40]
        else:
            picked = names[:25]
        for n in picked:
            try:
                o = getattr(obj, n)
            except Exception:
                continue
            k = kind(o)
            members.append({"name": n, "kind": k, "sig": sig(o)[:240] if k in ("class", "function", "callable") else "", "doc": first_line(doc_of(o)) if k != "value" else ""})
    out["members"] = members
    out["matched"] = bool(words)
sys.__stdout__.write("\n@@DOCS@@" + json.dumps(out, ensure_ascii=True) + "\n")
sys.__stdout__.flush()
`;

export interface DocsInfo {
	name: string;
	python?: string;
	exe?: string;
	error?: string;
	close?: string[];
	path?: string;
	kind?: string;
	dist?: string;
	version?: string;
	file?: string;
	signature?: string;
	doc?: string;
	submodules?: string[];
	count?: number;
	names?: string[];
	members?: { name: string; kind: string; sig: string; doc: string }[];
	matched?: boolean;
	missing?: string;
}
const KIND_KO: Record<string, string> = { module: "모듈", class: "클래스", function: "함수", property: "속성", callable: "부를 수 있는 것", value: "값" };

/** 실행 결과에서 '@@DOCS@@{...}' 줄 (불러오는 패키지가 섞어 쓴 글은 뺌). 없으면 null */
export function parseDocs(out: string): DocsInfo | null {
	const i = out.lastIndexOf("@@DOCS@@");
	if (i < 0) return null;
	try {
		return JSON.parse(out.slice(i + 8).split(/\r?\n/)[0]);
	} catch {
		return null;
	}
}

/** 문서 폴더에서 찾을 말: 이름의 끝 두 마디(SummaryWriter, add_scalar)와 찾을 말 (두 글자 넘는 것) */
export function docWords(name: string, query: string): string[] {
	const ws = [...name.split(/[./:]/).filter(Boolean).slice(-2), ...query.split(/[\s,]+/)].map((w) => w.toLowerCase().trim()).filter((w) => w.length >= 2);
	return [...new Set(ws)];
}

const DOC_EXT = /\.(md|markdown|txt|rst|adoc|html?)$/i;
/** 문서 폴더에서 찾은 줄들: 맞는 말이 많은 줄부터, 파일마다 묶어 (앞뒤 한 줄씩). max 자까지 */
export function searchDocs(dir: string, words: string[], max = 1500): { text: string; files: number } {
	const files: string[] = [];
	const walk = (d: string, depth: number) => {
		if (depth > 6 || files.length >= 3000) return;
		let ents: any[] = [];
		try {
			ents = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents) {
			if (e.name.startsWith(".") || e.name === "node_modules") continue;
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p, depth + 1);
			else if (DOC_EXT.test(e.name)) files.push(p);
		}
	};
	walk(dir, 0);
	if (!words.length || !files.length) return { text: "", files: files.length };
	type Hit = { f: number; i: number; s: number };
	const hits: Hit[] = [];
	const texts: string[][] = [];
	let bytes = 0;
	for (const [f, p] of files.entries()) {
		texts.push([]);
		try {
			const st = statSync(p);
			if (st.size > 3_000_000 || bytes > 50_000_000) continue;
			bytes += st.size;
			let t = decodeText(readFileSync(p)).text;
			if (/\.html?$/i.test(p))
				t = t
					.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
					.replace(/<(br|p|div|li|h\d|tr|pre)[^>]*>/gi, "\n")
					.replace(/<[^>]+>/g, " ")
					.replace(/&lt;/g, "<")
					.replace(/&gt;/g, ">")
					.replace(/&quot;/g, '"')
					.replace(/&#39;/g, "'")
					.replace(/&nbsp;/g, " ")
					.replace(/&amp;/g, "&");
			const lines = t.split(/\r?\n/);
			texts[f] = lines;
			for (const [i, l] of lines.entries()) {
				const low = l.toLowerCase();
				const s = words.filter((w) => low.includes(w)).length;
				if (s) hits.push({ f, i, s });
			}
		} catch {}
	}
	hits.sort((a, b) => b.s - a.s || a.f - b.f || a.i - b.i);
	const byFile = new Map<number, number[]>();
	for (const h of hits.slice(0, 60)) byFile.set(h.f, [...(byFile.get(h.f) || []), h.i]);
	const out: string[] = [];
	let size = 0;
	const rel = (p: string) => p.slice(dir.length).replace(/^[\\/]+/, "").split("\\").join("/");
	for (const [f, is] of byFile) {
		const lines = texts[f];
		const show = new Set<number>();
		for (const i of is.sort((a, b) => a - b).slice(0, 6)) for (const k of [i - 1, i, i + 1]) if (k >= 0 && k < lines.length && lines[k].trim()) show.add(k);
		const block = [`=== ${rel(files[f])}`, ...[...show].sort((a, b) => a - b).map((k) => `${k + 1}: ${lines[k].trim().slice(0, 200)}`)].join("\n");
		if (size + block.length > max) break;
		out.push(block);
		size += block.length + 1;
	}
	return { text: out.join("\n"), files: files.length };
}

/** 찾은 설명 -> 모델·사람이 읽을 글 (max 자까지: 머리·시그니처 -> 설명 앞부분 -> 맞는 하위 이름 -> 문서 폴더 -> 그 밖의 이름 차례로 자리를 줌) */
export function formatDocs(d: DocsInfo, query: string, folder: { text: string; files: number; dir: string }, max = DOCS_MAX): string {
	const py = d.python ? `Python ${d.python}${d.exe ? ` (${d.exe})` : ""}` : "";
	const folderPart = folder.text ? `문서 폴더(${tilde(folder.dir)})에서 찾은 줄:\n${folder.text}` : "";
	const parts: string[] = [];
	let room = max;
	const put = (s: string, cap = room) => {
		if (!s || room <= 0) return;
		const t = s.length > Math.min(cap, room) ? `${s.slice(0, Math.max(0, Math.min(cap, room) - 1))}…` : s;
		parts.push(t);
		room -= t.length + 1;
	};
	if (d.error) {
		put(`=== ${d.name}: 찾지 못함 (${d.error})`);
		put(py);
		if (d.close?.length) put(`비슷한 이름: ${d.close.join(", ")}`);
		put("설치 이름(pip)과 불러오는 이름이 다를 수 있습니다 (예: scikit-learn → sklearn, opencv-python → cv2, pyyaml → yaml)");
		put(folderPart);
		return parts.join("\n");
	}
	const ver = d.version ? ` · ${d.dist} ${d.version}` : "";
	put(`=== ${d.path} (${KIND_KO[d.kind || ""] || d.kind})${ver}${py ? ` · ${py}` : ""}`);
	if (d.missing) put(`'${d.missing}' 는 ${d.path} 에 없습니다. 아래 하위 이름에서 고르세요`);
	if (d.file) put(`파일: ${d.file}`);
	if (d.signature) put(`시그니처: ${d.path?.split(".").pop()}${d.signature}`, 800);
	if (d.doc) {
		const lines = d.doc.split("\n");
		let s = "";
		let k = 0;
		for (; k < lines.length && s.length + lines[k].length < 2000; k++) s += `${lines[k]}\n`;
		put(`설명:\n${s.trimEnd()}${k < lines.length ? `\n(… 설명 ${lines.length - k}줄 더: 파일에서 읽기)` : ""}`, 2200);
	}
	const ms = d.members || [];
	if (ms.length) {
		const head = d.matched ? `'${query}' 에 맞는 하위 이름 ${ms.length}개 (모두 ${d.count}개):` : `하위 이름 (모두 ${d.count}개, 처음 ${ms.length}개):`;
		const rows = ms.map((x) => `- ${x.name}${x.sig || (x.kind === "class" ? " (클래스)" : x.kind === "module" ? " (모듈)" : "")}${x.doc ? ` — ${x.doc}` : ""}`.slice(0, 300));
		put([head, ...rows].join("\n"), 1600);
	} else if (d.matched && d.count) put(`'${query}' 에 맞는 하위 이름 없음 (모두 ${d.count}개)`);
	put(folderPart, 1500);
	const shownNames = new Set(ms.map((x) => x.name));
	const others = (d.names || []).filter((n) => !shownNames.has(n));
	if (others.length) {
		let s = "";
		let k = 0;
		for (; k < others.length && s.length + others[k].length < 500; k++) s += `${k ? ", " : ""}${others[k]}`;
		put(`그 밖의 이름: ${s}${k < others.length ? ` … (${(d.count || others.length) - shownNames.size - k}개 더)` : ""}`);
	}
	if (d.submodules?.length) put(`하위 모듈: ${d.submodules.slice(0, 40).join(", ")}${d.submodules.length > 40 ? ` … (${d.submodules.length - 40}개 더)` : ""}`);
	put(`더 보기: docs_lookup name="${d.path}.<이름>" (query 로 좁히기)`);
	return parts.join("\n");
}

// Python 찾기·실행은 lib/python.ts (hooks.ts 의 문법 확인과 함께 씀)
export { pythonCandidates };
/** 노트북에서: 작업 폴더의 가상 환경, conda, pi 가 찾은 Python, python3, python 가운데 돌아가는 것으로 */
export function notebookDocsCommand(name: string, query: string): string {
	return [
		NB_FIND_PY,
		"[ -n \"$PY\" ] || { echo '@@DOCS@@{\"name\":\"\",\"error\":\"python\"}'; exit 0; }",
		`PYTHONIOENCODING=utf-8 PYTHONWARNINGS=ignore PYTHONDONTWRITEBYTECODE=1 TF_CPP_MIN_LOG_LEVEL=3 timeout 40 "$PY" - ${shq(name)} ${shq(query)} <<'PIDOCSEOF' 2>/dev/null`,
		DOCS_PY.trimEnd(),
		"PIDOCSEOF",
	].join("\n");
}

/** 찾기: 설치된 Python 패키지(지금 실행 위치) + 문서 폴더 -> 글 */
export async function lookupDocs(name: string, query: string): Promise<string> {
	const n = name.trim();
	const q = query.trim();
	if (!n) throw new Error("name 에 Python 모듈·클래스·함수 경로를 주세요 (예: torch.utils.tensorboard.SummaryWriter)");
	const wd = workDir();
	let info: DocsInfo | null;
	let raw = "";
	if (wd.remote) {
		raw = (await nbRun(notebookDocsCommand(n, q), wd.cwd || wd.home || "/")).out;
	} else {
		const py = await localPython(wd.cwd);
		if (!py) raw = '@@DOCS@@{"name":"","error":"python"}';
		else raw = (await runProc(py[0], [...py.slice(1), "-c", DOCS_PY, n, q], 40000)).out;
	}
	info = parseDocs(raw);
	const dir = docsDir();
	const folder = { ...searchDocs(dir, docWords(n, q)), dir };
	if (info?.error === "python")
		info = { name: n, error: `${wd.remote ? "노트북" : "이 컴퓨터"}에서 돌아가는 Python 을 찾지 못함 (작업 폴더의 .venv, PATH 의 python3·python)` };
	if (!info) info = { name: n, error: `설명을 읽지 못함${/시간 초과/.test(raw) ? " (40초 안에 불러오지 못함)" : ""}: ${raw.replace(/\s+/g, " ").trim().slice(-200)}` };
	if (!info.name) info.name = n;
	return formatDocs(info, q, folder);
}

// ---------------------------------------------------------------------------------------------------------------
// 팀 공유 폴더: <폴더>/skills/<이름>/SKILL.md, <폴더>/prompts/<이름>.md 를 settings.json 의 skills·prompts 목록에 등록
// ---------------------------------------------------------------------------------------------------------------
const norm = (p: string) => p.split("\\").join("/").replace(/\/+$/, "").toLowerCase();
/** 입력한 폴더 -> 절대 경로 (~, Git Bash 형식 /c/..., 역슬래시도 받음) */
function folder(arg: string, cwd: string): string {
	let s = arg.trim().replace(/^["']|["']$/g, "").split("\\").join("/");
	const m = s.match(/^\/([a-zA-Z])(\/.*)?$/);
	if (m && process.platform === "win32") s = `${m[1].toUpperCase()}:${m[2] || "/"}`;
	if (s === "~" || s.startsWith("~/")) s = homedir().split("\\").join("/") + s.slice(1);
	return (isAbsolute(s) || s.startsWith("//") ? s : resolve(cwd, s).split("\\").join("/")).replace(/\/+$/, "");
}
function readSettings(): any {
	const text = readFileSync(settingsFile, "utf8").replace(/^\uFEFF/, "");
	const v = JSON.parse(text);
	if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("settings.json 이 { } 형식이 아닙니다");
	return v;
}
function writeSettings(v: any) {
	copyFileSync(settingsFile, settingsFile + ".bak");
	writeFileSync(settingsFile, JSON.stringify(v, null, 2) + "\n");
}
const shared = (v: any) => [...(v.skills || []), ...(v.prompts || [])] as string[];

// ── /context: 다음 요청에 들어가는 것 (2026-11-05) ─────────────────────────────
const SECTION_LABEL: Record<string, string> = {
	preamble: "pi 기본 안내",
	tools: "도구 안내",
	rules: "규칙",
	docs: "pi 문서 안내",
	project_context: "지침 파일 (AGENTS.md 등)",
	skills: "스킬 목록",
	cwd: "작업 폴더",
	team_rules: "팀 규칙",
	recent_work: "작업 기록 (지난 세션)",
};
export type CtxSection = { name: string; label: string; chars: number; parts?: { name: string; chars: number }[]; count?: number };
/** 시스템 프롬프트 -> 부분마다 글자 수 (pi 0.87: 앞 글 + <이름>…</이름> 덩어리. 지침 파일은 파일마다, 스킬은 수도) */
export function promptSections(system: string): CtxSection[] {
	const out: CtxSection[] = [];
	const re = /^<([a-z_]+)>\n([\s\S]*?)\n<\/\1>$/gm;
	let last = 0;
	let m: RegExpExecArray | null;
	const pre: string[] = [];
	while ((m = re.exec(system))) {
		pre.push(system.slice(last, m.index));
		last = m.index + m[0].length;
		const s: CtxSection = { name: m[1], label: SECTION_LABEL[m[1]] || `<${m[1]}>`, chars: m[0].length };
		if (m[1] === "project_context")
			s.parts = [...m[2].matchAll(/<project_instructions path="([^"]+)">\n[\s\S]*?\n<\/project_instructions>/g)].map((x) => ({ name: tilde(x[1]), chars: x[0].length }));
		if (m[1] === "skills") s.count = (m[2].match(/<skill>/g) || []).length;
		out.push(s);
	}
	pre.push(system.slice(last));
	const rest = pre.join("").trim().length;
	if (rest) out.unshift({ name: "preamble", label: SECTION_LABEL.preamble, chars: rest });
	return out;
}

// ── 작은 모델 방어 (model_profile: small) ───────────────────────────

/** 문자열에서 startIndex 이후의 균형 잡힌 { ... } JSON 블록 찾기 */
function findBalancedJson(text: string, startIndex: number): { json: string; start: number; end: number } | null {
	const start = text.indexOf("{", startIndex);
	if (start === -1) return null;
	let depth = 0;
	let inString = false;
	let escape = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (ch === "\\") {
			escape = true;
			continue;
		}
		if (ch === '"') {
			inString = !inString;
			continue;
		}
		if (!inString) {
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					return { json: text.slice(start, i + 1), start, end: i + 1 };
				}
			}
		}
	}
	return null;
}

export interface ExtractedToolCall {
	start: number;
	end: number;
	name: string;
	arguments: Record<string, any>;
	raw: string;
}

/** 답 글에서 샌 도구 호출(꼴 a, b, c)을 찾아 추출 */
export function extractToolCalls(
	text: string,
	availableTools?: Set<string> | string[],
): { toolCalls: any[]; remainingText: string } {
	if (!text) return { toolCalls: [], remainingText: "" };
	const toolsSet = availableTools
		? availableTools instanceof Set
			? availableTools
			: new Set(availableTools)
		: new Set(["bash", "read", "edit", "write"]);

	const matches: ExtractedToolCall[] = [];

	// 1) 꼴 (b): Qwen XML <function=이름>...</function> (선택적으로 <tool_call>로 감싸짐)
	const xmlRegex = /(?:<tool_call>\s*)?<function=([a-zA-Z0-9_\-.:]+)>([\s\S]*?)<\/function>(?:\s*<\/tool_call>)?/gi;
	let m: RegExpExecArray | null;
	while ((m = xmlRegex.exec(text)) !== null) {
		const name = m[1].trim();
		if (!toolsSet.has(name)) continue;
		const body = m[2];
		const paramRegex = /<parameter=([a-zA-Z0-9_\-.:]+)>([\s\S]*?)<\/parameter>/gi;
		const args: Record<string, any> = {};
		let pm: RegExpExecArray | null;
		while ((pm = paramRegex.exec(body)) !== null) {
			const pName = pm[1].trim();
			const pValRaw = pm[2].trim();
			let pVal: any = pValRaw;
			try {
				pVal = JSON.parse(pValRaw);
			} catch {
				pVal = pValRaw;
			}
			args[pName] = pVal;
		}
		if (typeof args === "object" && args !== null && !Array.isArray(args)) {
			matches.push({
				start: m.index,
				end: m.index + m[0].length,
				name,
				arguments: args,
				raw: m[0],
			});
		}
	}

	// 2) 꼴 (a): <tool_call>{"name":...,"arguments":{...}}</tool_call>
	const toolCallRegex = /<tool_call>([\s\S]*?)<\/tool_call>/gi;
	while ((m = toolCallRegex.exec(text)) !== null) {
		const start = m.index;
		const end = m.index + m[0].length;
		if (matches.some((e) => Math.max(start, e.start) < Math.min(end, e.end))) continue;
		const inner = m[1].trim();
		try {
			const obj = JSON.parse(inner);
			if (obj && typeof obj === "object" && !Array.isArray(obj)) {
				const name = String(obj.name || "").trim();
				if (toolsSet.has(name)) {
					const rawArgs = obj.arguments ?? obj.parameters ?? {};
					let args = rawArgs;
					if (typeof rawArgs === "string") {
						try { args = JSON.parse(rawArgs); } catch {}
					}
					if (typeof args === "object" && args !== null && !Array.isArray(args)) {
						matches.push({
							start,
							end,
							name,
							arguments: args,
							raw: m[0],
						});
					}
				}
			}
		} catch {}
	}

	// 3) 꼴 (c): 코드 블록이나 맨 JSON (이름이 쓸 수 있는 도구이고 그 밖의 글이 200자 안쪽일 때만)
	if (matches.length === 0) {
		// 코드 블록 먼저 확인
		const codeBlockRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
		while ((m = codeBlockRegex.exec(text)) !== null) {
			const candidate = m[1].trim();
			try {
				const obj = JSON.parse(candidate);
				if (obj && typeof obj === "object" && !Array.isArray(obj)) {
					const name = String(obj.name || "").trim();
					if (toolsSet.has(name)) {
						const rawArgs = obj.arguments ?? obj.parameters ?? {};
						let args = rawArgs;
						if (typeof rawArgs === "string") {
							try { args = JSON.parse(rawArgs); } catch {}
						}
						if (typeof args === "object" && args !== null && !Array.isArray(args)) {
							const otherText = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim();
							if (otherText.length <= 200) {
								matches.push({
									start: m.index,
									end: m.index + m[0].length,
									name,
									arguments: args,
									raw: m[0],
								});
								break;
							}
						}
					}
				}
			} catch {}
		}

		// 코드 블록이 없으면 맨 JSON 확인
		if (matches.length === 0) {
			let searchIdx = 0;
			while (searchIdx < text.length) {
				const found = findBalancedJson(text, searchIdx);
				if (!found) break;
				try {
					const obj = JSON.parse(found.json);
					if (obj && typeof obj === "object" && !Array.isArray(obj)) {
						const name = String(obj.name || "").trim();
						if (toolsSet.has(name)) {
							const rawArgs = obj.arguments ?? obj.parameters ?? {};
							let args = rawArgs;
							if (typeof rawArgs === "string") {
								try { args = JSON.parse(rawArgs); } catch {}
							}
							if (typeof args === "object" && args !== null && !Array.isArray(args)) {
								const otherText = (text.slice(0, found.start) + text.slice(found.end)).trim();
								if (otherText.length <= 200) {
									matches.push({
										start: found.start,
										end: found.end,
										name,
										arguments: args,
										raw: found.json,
									});
									break;
								}
							}
						}
					}
				} catch {}
				searchIdx = found.start + 1;
			}
		}
	}

	matches.sort((a, b) => a.start - b.start);

	const toolCalls: any[] = [];
	let remainingText = "";
	let lastIndex = 0;
	let counter = 0;

	for (const match of matches) {
		remainingText += text.slice(lastIndex, match.start);
		lastIndex = match.end;
		counter++;
		toolCalls.push({
			type: "toolCall",
			id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${counter}`,
			name: match.name,
			arguments: match.arguments,
			recovered: true,
		});
	}
	remainingText += text.slice(lastIndex);

	return { toolCalls, remainingText };
}

/** 답에 섞인 생각 글(<think>...</think> 또는 여는 태그 없는 </think> 앞부분)을 분리 */
export function stripThinking(text: string): { thinking: string; text: string } {
	if (!text) return { thinking: "", text: "" };
	const thinkingParts: string[] = [];
	let cleanText = text;

	// Case 1: 여는 태그 없이 </think> 만 있는 경우
	if (!cleanText.includes("<think>") && cleanText.includes("</think>")) {
		const idx = cleanText.indexOf("</think>");
		const th = cleanText.slice(0, idx).trim();
		if (th) thinkingParts.push(th);
		cleanText = cleanText.slice(idx + "</think>".length);
	} else {
		// Case 2: <think>...</think> 태그 (또는 닫히지 않은 <think>)
		cleanText = cleanText.replace(/<think>([\s\S]*?)(?:<\/think>|$)/gi, (_m, p1) => {
			const th = String(p1 || "").trim();
			if (th) thinkingParts.push(th);
			return "";
		});
	}

	return {
		thinking: thinkingParts.join("\n\n").trim(),
		text: cleanText.trim(),
	};
}

/** assistant 메시지의 샌 도구 호출을 복원하고 생각 글을 분리 */
export function recoverAssistantMessage(
	message: any,
	availableTools?: Set<string> | string[],
): { modified: boolean; recoveredCount: number; message: any } {
	if (message?.role !== "assistant") return { modified: false, recoveredCount: 0, message };

	const content = Array.isArray(message.content) ? message.content : [];
	const hasToolCalls = content.some((c: any) => c?.type === "toolCall");

	// 텍스트 블록 수집
	let fullText = "";
	const nonTextBlocks: any[] = [];
	for (const block of content) {
		if (block?.type === "text") {
			fullText += (fullText ? "\n" : "") + (block.text || "");
		} else {
			nonTextBlocks.push(block);
		}
	}

	// 1) 도구 호출 추출 (toolCall 블록이 하나도 없을 때만)
	let recoveredToolCalls: any[] = [];
	let textAfterTools = fullText;
	if (!hasToolCalls) {
		const extracted = extractToolCalls(fullText, availableTools);
		recoveredToolCalls = extracted.toolCalls;
		textAfterTools = extracted.remainingText;
	}

	// 2) 생각 글 걷어내기
	const stripped = stripThinking(textAfterTools);
	const thinkingText = stripped.thinking;
	const finalText = stripped.text;

	const toolRecovered = recoveredToolCalls.length > 0;
	const thinkingRemoved = !!thinkingText || finalText !== fullText;

	if (!toolRecovered && !thinkingRemoved) {
		return { modified: false, recoveredCount: 0, message };
	}

	const newContent: any[] = [];

	// 기존 thinking 블록
	for (const b of nonTextBlocks) {
		if (b?.type === "thinking") newContent.push(b);
	}
	// 새로 추출된 thinking
	if (thinkingText) {
		newContent.push({ type: "thinking", thinking: thinkingText });
	}

	// 기타 블록 (image 등)
	for (const b of nonTextBlocks) {
		if (b?.type !== "thinking" && b?.type !== "toolCall") newContent.push(b);
	}

	// 텍스트 블록
	if (finalText) {
		newContent.push({ type: "text", text: finalText });
	}

	// 기존 toolCall 블록
	for (const b of nonTextBlocks) {
		if (b?.type === "toolCall") newContent.push(b);
	}
	// 복원된 toolCall 블록
	for (const tc of recoveredToolCalls) {
		newContent.push(tc);
	}

	const newMessage = {
		...message,
		content: newContent,
	};

	if (toolRecovered) {
		newMessage.stopReason = "toolUse";
	}

	return {
		modified: true,
		recoveredCount: recoveredToolCalls.length,
		message: newMessage,
	};
}

/** 세션 메시지에서 도구 호출·실패·반복 등을 집계 (30줄 안쪽) */
export function summarizeToolUsage(messages: any[]): string[] {
	let toolCalls = 0;
	let recoveredCalls = 0;
	const byName: Record<string, number> = {};
	let toolErrors = 0;
	let editNotFoundSame = 0;
	let argValidationErrors = 0;
	let kitBlocked = 0;
	let otherErrors = 0;
	let answerToolLike = 0;
	let todoCalls = 0;
	let stepDone = 0;
	const callKeys: string[] = [];
	for (const m of messages || []) {
		const role = String(m?.role || "");
		if (role === "assistant") {
			const text = msgText(m);
			if (looksLikeToolCall(text)) answerToolLike++;
			stepDone += (text.match(/\[(\d+)단계 완료\]/g) || []).length;
			const content = Array.isArray(m.content) ? m.content : [];
			for (const p of content) {
				if (p?.type === "toolCall") {
					toolCalls++;
					if (p.recovered || String(p.id || "").includes("rec")) recoveredCalls++;
					const name = String(p.name || "");
					byName[name] = (byName[name] || 0) + 1;
					if (name === "todo") todoCalls++;
					callKeys.push(`${name}:${JSON.stringify(p.arguments ?? {})}`);
				}
			}
		} else if (role === "toolResult" && m.isError) {
			toolErrors++;
			const text = msgText(m);
			const tn = String(m.toolName || "");
			if (tn === "edit" && (/찾지 못함/.test(text) || /같은 글/.test(text) || /페이지에 없는 글/.test(text))) {
				editNotFoundSame++;
			} else if (/인자|인수|매개변수|schema|validation|필수|required|올바르지 않은|잘못된/.test(text)) {
				argValidationErrors++;
			} else if (/리뷰 대기|할 일 목록|계획 모드|위험 명령|확인|거절|막힘|허용하지 않음/.test(text)) {
				kitBlocked++;
			} else {
				otherErrors++;
			}
		}
	}
	const counts: Record<string, number> = {};
	for (const k of callKeys) counts[k] = (counts[k] || 0) + 1;
	const repeats = Object.values(counts).filter((c) => c > 3).length;
	const top = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 5);
	const lines: string[] = [];
	lines.push("── 세션 집계 ──");
	lines.push(` 도구 호출: ${toolCalls}회${top.length ? ` (${top.map(([n, c]) => `${n} ${c}회`).join(", ")})` : ""}`);
	lines.push(` 받아낸 호출: ${recoveredCalls}개`);
	lines.push(` 실패한 도구 결과: ${toolErrors}개 (edit 찾지못함/같은글 ${editNotFoundSame}, 인자검증 ${argValidationErrors}, 키트막음 ${kitBlocked}, 그밖 ${otherErrors})`);
	lines.push(` 도구처럼 보이는 글 답: ${answerToolLike}개 / 같은 도구·인자 3회 초과 반복: ${repeats}개`);
	lines.push(` todo 호출: ${todoCalls}회 / 답의 [N단계 완료]: ${stepDone}회`);
	return lines.slice(0, 30);
}

const imagesOf = (m: any) => (Array.isArray(m?.content) ? m.content.filter((p: any) => p?.type === "image").length : 0);
export type CtxInput = {
	system: string;
	tools: { name: string; description?: string; parameters?: unknown }[];
	messages: any[];
	usage?: { tokens: number | null; contextWindow: number; percent: number | null } | null;
	provider?: string;
	maxChars?: number; // 중계 서버가 한 번에 보내는 한도 (Copilot·사내AI)
	sent?: boolean; // system 이 지난 요청 때 실제로 보낸 지침인지 (요청 때 확장이 더한 것까지)
	pending?: string[]; // 첫 요청 전: 요청 때 더해져 아직 system 에 없는 것 (jupyter 모드의 노트북 지침 파일 등)
};
const n0 = (x: number) => x.toLocaleString("en-US");
/** /context 화면 (줄 목록) */
export function contextReport(c: CtxInput): string[] {
	const secs = promptSections(c.system);
	const toolChars = c.tools.reduce((a, t) => a + JSON.stringify({ name: t.name, description: t.description || "", parameters: t.parameters ?? {} }).length, 0);
	const groups: Record<string, { n: number; chars: number }> = { 요청: { n: 0, chars: 0 }, 답: { n: 0, chars: 0 }, "도구 결과": { n: 0, chars: 0 }, 요약: { n: 0, chars: 0 } };
	const big: { name: string; chars: number }[] = [];
	let images = 0;
	for (const m of c.messages) {
		const role = String(m?.role || "");
		if (role === "system") continue; // 지침은 위에서 따로
		const g = role === "assistant" ? "답" : role === "toolResult" ? "도구 결과" : /Summary$/.test(role) ? "요약" : "요청";
		const chars = msgText(m).length;
		groups[g].n++;
		groups[g].chars += chars;
		images += imagesOf(m);
		if (role === "toolResult") big.push({ name: String(m.toolName || "도구"), chars });
	}
	const talk = Object.values(groups).reduce((a, g) => a + g.chars, 0);
	const total = c.system.length + toolChars + talk;
	const pct = (x: number) => (total ? ` (${Math.round((x / total) * 100)}%)` : "");
	const lines = [`── 다음 요청에 들어가는 것 (pi 가 보내는 글, 모두 ${n0(total)}자) ── 닫기: /context 다시 입력 또는 요청 보내기`];
	lines.push(` 지침 (시스템 프롬프트) ${n0(c.system.length)}자${pct(c.system.length)}`);
	for (const s of [...secs].sort((a, b) => b.chars - a.chars)) {
		lines.push(`   ${s.label} ${n0(s.chars)}자${s.count !== undefined ? ` (스킬 ${s.count}개)` : ""}`);
		for (const p of [...(s.parts || [])].sort((a, b) => b.chars - a.chars).slice(0, 6)) lines.push(`     - ${p.name} ${n0(p.chars)}자`);
	}
	if (c.sent) lines.push("   (지난 요청 때 실제로 보낸 지침: 요청 때 확장이 더한 것까지)");
	else if (c.pending?.length) lines.push(`   첫 요청 전이라 요청 때 더하는 것은 아직 빠짐: ${c.pending.join(" · ")} (첫 요청 뒤 /context 에 보임)`);
	lines.push(` 도구 설명 ${c.tools.length}개 ${n0(toolChars)}자${pct(toolChars)}`);
	const msgCount = Object.values(groups).reduce((a, g) => a + g.n, 0);
	lines.push(` 대화 기록 ${n0(talk)}자${pct(talk)} (메시지 ${msgCount}개${images ? `, 그림 ${images}개는 글자 수에서 뺌` : ""})`);
	for (const [k, g] of Object.entries(groups)) if (g.n) lines.push(`   ${k} ${g.n}개 ${n0(g.chars)}자`);
	const top = big.sort((a, b) => b.chars - a.chars).slice(0, 3).filter((b) => b.chars >= 2000);
	if (top.length) lines.push(`   큰 도구 결과: ${top.map((b) => `${b.name} ${n0(b.chars)}자`).join(" · ")}`);
	if (c.usage?.contextWindow)
		lines.push(
			` 모델 기준 맥락: ${c.usage.tokens == null ? "아직 모름 (요약 직후 등, 다음 답 뒤에 보임)" : `약 ${n0(c.usage.tokens)} 토큰 / ${n0(c.usage.contextWindow)} (${Math.round(c.usage.percent ?? 0)}%)`}. 차면 pi 가 앞 대화를 요약합니다 (/compact 로 직접)`,
		);
	if (c.provider === "copilot" || c.provider === "inhouse") {
		const who = c.provider === "inhouse" ? "사내AI" : "Copilot";
		lines.push(` ${who}: 같은 대화에서는 새로 생긴 메시지만 보내고, 새 대화를 열 때(새 세션·지침이 바뀜 등)는 지침·도구·대화 기록을 모두 보냅니다`);
		if (c.maxChars)
			lines.push(
				`   한 번에 보내는 한도 ${n0(c.maxChars)}자 (내 설정 max_chars): 새 대화의 첫 메시지는 약 ${Math.max(1, Math.ceil(total / c.maxChars))}조각` +
					`${total > c.maxChars ? " (넘는 만큼 나눠 보내거나, attach_long_text 면 글 파일로 붙임)" : ""}`,
			);
	}
	const pc = secs.find((s) => s.name === "project_context");
	if (pc && c.system.length && pc.chars / c.system.length > 0.5) lines.push(" 줄이려면: 지침 파일이 지침의 절반이 넘습니다. 오래된 '## 기억할 것' 줄이나 다른 도구의 지침(CLAUDE.md 등)을 정리하세요 (/rules 로 어떤 파일인지)");
	if (top.length && talk > c.system.length) lines.push(" 줄이려면: 대화 기록이 큽니다. 하던 일이 끝났으면 /new (작업 기록은 새 세션에 알려 줌), 이어 가려면 /compact");
	return lines;
}

/** 중계 서버가 한 번에 보내는 한도 (내 설정 파일, 없으면 기본값: Copilot 60000, 사내AI 10000) */
function relayMaxChars(provider: string | undefined): number | undefined {
	const j = (p: string) => {
		try {
			return JSON.parse(read(p) || "{}");
		} catch {
			return {};
		}
	};
	if (provider === "inhouse") return Number(j(join(agentDir, "inhouse.json")).max_chars) || 10000;
	if (provider === "copilot") return Number(j(process.env.PI_COPILOT_USER_CONFIG || join(agentDir, "bridge.json")).max_chars) || 60000;
	return undefined;
}

export default function (pi: ExtensionAPI) {
	((globalThis as any).__piKitLoadedVersion ||= version());
	let shown: string | null = null; // 지금 띄운 것 ("kit" | "doctor")
	const show = (ctx: any, what: string, lines: string[] | undefined) => {
		// 한 덩어리로 넘김: pi 화면은 줄 목록을 10줄까지만 보여 줌 (/doctor 요약이 잘림)
		ctx.ui.setWidget("pi-kit", lines && [lines.join("\n")]);
		shown = lines ? what : null;
	};
	// /exit: pi 의 끝내기 명령은 /quit 이다. 다른 도구 습관으로 /exit 을 치면 요청으로 보내지므로 같은 일을 하게 한다
	pi.registerCommand("exit", {
		description: "pi 끝내기 (/quit 과 같음)",
		handler: async (_args, ctx) => {
			ctx.shutdown();
		},
	});
	pi.registerCommand("kit", {
		description: "pi 빠른 도움말. /kit share <폴더> 로 팀 공유 폴더의 스킬·명령 등록, /kit unshare <폴더> 로 빼기, /kit env 로 실행 환경(버전) 조사",
		handler: async (args, ctx) => {
			const [sub, ...rest] = (args || "").trim().split(/\s+/);
			if (sub === "share" || sub === "unshare") return share(sub, rest.join(" "), ctx);
			if (sub === "env") return env(ctx);
			if (shown === "kit") return show(ctx, "kit", undefined);
			show(ctx, "kit", helpLines());
		},
	});

	function bridgeConfigPath() {
		return process.env.PI_COPILOT_USER_CONFIG || join(agentDir, "bridge.json");
	}
	function readBridgeJson(): any {
		try {
			return JSON.parse(readFileSync(bridgeConfigPath(), "utf8").replace(/^\uFEFF/, "")) || {};
		} catch {
			return {};
		}
	}
	function writeBridgeJson(v: any) {
		writeFileSync(bridgeConfigPath(), JSON.stringify(v, null, 2) + "\n");
	}
	pi.registerCommand("role", {
		description: "pi 역할 바꾸기: /role 리뷰(review) · /role 개발(develop) · /role 끔(off). 다른 설정은 그대로, 다음 요청부터 적용",
		handler: async (args, ctx) => {
			const raw = String(args || "").trim();
			const current = getRole();
			if (!raw) {
				const label = ROLE_LABEL[current];
				const cfg = readBridgeJson();
				const set = cfg.role || "(없음: off)";
				return show(ctx, "kit", [
					`── pi 역할 ──`,
					` 지금: ${label} (설정 role: ${set})`,
					` /role 리뷰 또는 /role review   → 설계·리뷰 역할`,
					` /role 개발 또는 /role develop  → 개발 역할`,
					` /role 끔 또는 /role off       → 역할 나누지 않음 (기본)`,
					`설정 파일 ${tilde(bridgeConfigPath())} 의 role 키만 바꾸고, 다음 요청부터 적용됩니다.`,
				]);
			}
			const next = ROLE_NAMES[raw.toLowerCase()];
			if (!next) return ctx.ui.notify(`모르는 역할입니다: "${raw}". /role 리뷰 · /role 개발 · /role 끔`, "warning");
			const cfg = readBridgeJson();
			cfg.role = next;
			writeBridgeJson(cfg);
			ctx.ui.notify(`역할을 ${ROLE_LABEL[next]}(으)로 바꿨습니다. 다음 요청부터 적용됩니다 (설정 파일: ${tilde(bridgeConfigPath())}).`, "info");
		},
	});

	pi.on("before_agent_start", async (event: any) => {
		const g = event?.systemPromptOptions?.promptGuidelines;
		addKitGuides(g);
		// 역할 메모 파일 내용을 역할 지침 줄 다음에 넣음 (파일이 없거나 비면 넣지 않음, 너무 길면 앞부분만)
		if (Array.isArray(g) && roleGuide()) {
			// 이 pi 의 로컬 설정 폴더에만 있는 메모 (jupyter 모드의 PC pi 는 PC 쪽, API 키트는 노트북 쪽이라 두 pi 가 섞이지 않음)
			const notes = read(join(agentDir, "role-notes.md")).trim();
			if (notes && !g.includes(notes)) {
				const max = 1500;
				g.push(notes.length > max ? `${notes.slice(0, max - 10)}\n(… role-notes.md 앞부분만)` : notes);
			}
		}
	});

	// /kit env 로 지침에 적은 실행 환경은 pi 를 시작할 때 읽으므로, 지금 대화에는 다음 요청 앞에 붙여 바로 알린다
	// (/reload 는 Copilot 새 대화를 열어 느리므로 쓰지 않음. /remember 와 같은 방식)
	const E: { note: string } = ((globalThis as any).__piKitEnv ||= { note: "" });
	pi.on("session_start", async (event: any, ctx: any) => {
		if (process.env.PI_SUBAGENT === "1") return;
		if (event?.reason !== "reload") E.note = "";
		checkVersionChange(ctx);
		notifyCopyHint(ctx);
	});

	interface ThinkingPi {
		getThinkingLevel?: () => string;
		setThinkingLevel?: (level: string) => void;
	}
	const thinkingPi = pi as ThinkingPi;
	const CT = (globalThis.__piCompactThinking ||= { originalLevel: null, targetLevel: null });

	// 되돌릴 때 지금 수준이 키트가 낮춘 값 그대로일 때만 되돌림 (요약 중에 사용자가 바꿨으면 그 선택을 둠).
	//  thinking_level_select 이벤트로 가리지 않음: pi 는 그 이벤트를 기다리지 않고(void) 보내서, 키트가 바꾼 것도 늦게 와 사용자 변경으로 잘못 읽힐 수 있음
	function restoreCompactThinkingLevel() {
		const { originalLevel, targetLevel } = CT;
		CT.originalLevel = null;
		CT.targetLevel = null;
		if (!originalLevel) return;
		const get = thinkingPi.getThinkingLevel;
		const set = thinkingPi.setThinkingLevel;
		if (!get || !set || get() !== targetLevel) return;
		set(originalLevel);
	}

	function setCompactThinkingLevelForSummary() {
		const cfg = getCompactThinkingConfig();
		if (cfg === "keep") return;
		const get = thinkingPi.getThinkingLevel;
		const set = thinkingPi.setThinkingLevel;
		if (!get || !set) return;
		const current = get();
		// 지금 생각을 끈 상태면 요약에서 켜지 않음. 이미 바꿀 수준이면 할 것 없음
		if (current === "off" || current === cfg) return;
		if (CT.originalLevel === null) CT.originalLevel = current;
		set(cfg);
		// 모델이 그 수준을 못 쓰면 pi 가 가까운 수준으로 맞춤: 실제로 들어간 값을 기억해야 되돌릴 때 비교가 맞음
		CT.targetLevel = get();
	}

	pi.on("input", async (event: any, ctx: any) => {
		if (event?.source !== "extension") {
			checkVersionChange(ctx);
			restoreCompactThinkingLevel();
		}
		if (!E.note || !event.text || event.text.startsWith("/")) return;
		const text = `${E.note}\n\n${event.text}`;
		E.note = "";
		return transformInput(event.text, text);
	});

	pi.on("session_before_compact", async () => setCompactThinkingLevelForSummary());
	pi.on("session_compact", async () => restoreCompactThinkingLevel());
	pi.on("session_compact_failed", async (_event: any) => restoreCompactThinkingLevel());

	async function env(ctx: any) {
		const wd = workDir();
		const bridge = isBridge();
		const place = wd.remote || !bridge ? "notebook" : "pc";
		const where = wd.remote ? "Kubeflow 노트북 (jupyter 모드)" : bridge ? "이 PC (Git Bash)" : "이 노트북";
		ctx.ui.notify(`${where}의 실행 환경을 조사하는 중입니다 (읽기만 함)...`, "info");
		let out: string;
		try {
			out = wd.remote ? (await nbRun(ENV_PROBE, wd.home || wd.cwd)).out : await run("bash", ["-c", ENV_PROBE], 60000);
		} catch (e) {
			return ctx.ui.notify(`실행 환경을 조사하지 못했습니다: ${(e as Error).message}`, "error");
		}
		const items = parseEnv(out);
		if (!items.length) return ctx.ui.notify(`조사 결과를 읽지 못했습니다: ${out.trim().slice(0, 300) || "(출력 없음)"}`, "error");
		const list = items.map(([k, v]) => `- ${k}: ${v}`).join("\n");
		const ok = await ctx.ui.confirm(
			"실행 환경",
			`${where}\n${list}\n\n내 지침(${A}/AGENTS.md)의 '실행 환경' 부분에 적을까요? 다음 요청부터 pi 가 이 버전에 맞춰 일합니다.`,
		);
		if (!ok) return;
		const file = join(agentDir, "AGENTS.md");
		const d = new Date();
		const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
		try {
			writeFileSync(file, putEnv(read(file), place, where, items, date));
		} catch (e) {
			return ctx.ui.notify(`${A}/AGENTS.md 에 적지 못했습니다: ${(e as Error).message}`, "error");
		}
		E.note = `(사용자가 /kit env 로 실행 환경을 조사해 지침에 적었습니다. 코드와 명령은 이 버전에 맞춰 주세요: ${where} / ${items
			.map(([k, v]) => `${k} ${v}`)
			.join(" / ")})`;
		ctx.ui.notify(`${A}/AGENTS.md 에 '실행 환경: ${where}' 을 적었습니다. 다음 요청부터 반영합니다 (다시 조사: /kit env).`, "info");
	}
	async function share(sub: string, arg: string, ctx: any) {
		let v: any;
		try {
			v = readSettings();
		} catch (e) {
			return ctx.ui.notify(`settings.json 을 읽지 못했습니다: ${(e as Error).message}`, "error");
		}
		if (!arg) {
			const list = shared(v);
			return ctx.ui.notify(list.length ? `등록된 공유 폴더: ${list.join(", ")}` : "등록된 공유 폴더가 없습니다. /kit share <폴더>", "info");
		}
		const dir = folder(arg, process.cwd());
		const subs = { skills: `${dir}/skills`, prompts: `${dir}/prompts` };
		if (sub === "unshare") {
			let n = 0;
			for (const key of ["skills", "prompts"] as const) {
				if (!Array.isArray(v[key])) continue;
				const keep = v[key].filter((x: string) => norm(x) !== norm(subs[key]) && norm(x) !== norm(dir));
				n += v[key].length - keep.length;
				if (keep.length) v[key] = keep;
				else delete v[key];
			}
			if (!n) return ctx.ui.notify(`등록되어 있지 않은 폴더입니다: ${dir}`, "warning");
			writeSettings(v);
			ctx.ui.notify(`공유 폴더 등록을 뺐습니다: ${dir}. 다시 읽는 중...`, "info");
			return ctx.reload();
		}
		let isDir = false;
		try {
			isDir = statSync(dir).isDirectory();
		} catch {}
		if (!isDir) return ctx.ui.notify(`그 폴더가 없거나 열 수 없습니다: ${dir}`, "error");
		const missing = (["skills", "prompts"] as const).filter((k) => !existsSync(subs[k]));
		if (missing.length === 2) {
			const ok = await ctx.ui.confirm(
				"공유 폴더 만들기",
				`${dir} 안에 skills·prompts 폴더가 없습니다. 새로 만들까요?\n(스킬: skills/<이름>/SKILL.md, 명령: prompts/<이름>.md)`,
			);
			if (!ok) return;
			for (const k of missing) mkdirSync(subs[k], { recursive: true });
		}
		const added: string[] = [];
		for (const key of ["skills", "prompts"] as const) {
			if (!existsSync(subs[key])) continue;
			const list: string[] = Array.isArray(v[key]) ? v[key] : [];
			if (list.some((x) => norm(x) === norm(subs[key]))) continue;
			v[key] = [...list, subs[key]];
			added.push(subs[key]);
		}
		if (!added.length) return ctx.ui.notify(`이미 등록된 폴더입니다: ${dir}`, "info");
		writeSettings(v);
		ctx.ui.notify(`공유 폴더를 등록했습니다: ${added.join(", ")}. 다시 읽는 중...`, "info");
		return ctx.reload();
	}
	// ── /watch ──────────────────────────────────────────────────────────────
	const note = (ctx: any, msg: string, level = "info") => {
		try {
			if (WS.ctx === ctx) ctx.ui.notify(msg, level);
		} catch {}
	};
	const paint = (ctx: any) => {
		try {
			const w = WS.w;
			if (!w) return ctx.ui.setStatus("watch", undefined);
			const fg = (c: string, s: string) => (ctx.ui.theme?.fg ? ctx.ui.theme.fg(c, s) : s);
			const name = fileName(w.t);
			if (w.exit !== null) {
				const s = watchStatus(name, [w.exit === 0 ? "끝남" : `오류로 끝남 exit=${w.exit}`, ago(w.ended - w.started), "/watch 보내기"], "");
				return ctx.ui.setStatus("watch", fg(w.exit === 0 ? "success" : "error", s));
			}
			const now = Date.now();
			const still = w.size >= 0 && now - w.grew >= IDLE_MS;
			const parts = [ago(now - w.started), w.error ? "읽지 못함" : still ? `${ago(now - w.grew)}째 그대로` : ""];
			ctx.ui.setStatus("watch", fg(w.error || still ? "warning" : "muted", watchStatus(name, parts, w.last[w.last.length - 1] || "")));
		} catch {}
	};
	const watchStop = () => {
		if (WS.timer) clearInterval(WS.timer);
		WS.timer = null;
	};
	const watchArm = () => {
		watchStop();
		if (!WS.ctx || !WS.w || WS.w.exit !== null) return;
		WS.timer = setInterval(() => void watchTick(), WATCH_MS);
		(WS.timer as any).unref?.();
	};
	/** 로그 끝부분을 pi 에게 요청으로 보냄. 끝난 작업이면 지켜보기도 끝 */
	const watchSend = (ctx: any, w: Watch, ask: string) => {
		let body = w.last.slice(-40).join("\n");
		if (body.length > 4000) body = "…" + body.slice(-4000);
		const where = shownPath(w.t);
		const head =
			w.exit === null
				? `지켜보는 로그 ${where} 의 끝부분입니다 (아직 진행 중, 지켜본 지 ${ago(Date.now() - w.started)}).`
				: `작업이 ${w.exit === 0 ? "끝났습니다" : `오류로 끝났습니다 (exit ${w.exit})`}. 로그 ${where} 의 끝부분입니다.`;
		const req = ask || (w.exit === null ? "진행 상황을 짧게 정리해 주세요." : w.exit === 0 ? "결과를 짧게 정리해 주세요." : "오류의 원인과 고칠 곳을 찾아 주세요.");
		const text = `${head}\n\`\`\`\n${body || "(빈 로그)"}\n\`\`\`\n${req}`;
		if (w.exit !== null && WS.w === w) {
			WS.w = null;
			paint(ctx);
		}
		try {
			if (ctx.isIdle()) return void pi.sendUserMessage(text);
			pi.sendUserMessage(text, { deliverAs: "followUp" });
			note(ctx, "지금 하는 작업이 끝나면 보냅니다", "info");
		} catch (e) {
			note(ctx, `보내지 못했습니다: ${(e as Error).message}`, "error");
		}
	};
	/** 끝남: 벨과 알림. ask: 쉬고 있으면 끝부분을 보낼지 물음 (/watch 보내기 로 부를 때는 묻지 않음) */
	const watchDone = async (ctx: any, w: Watch, code: number, ask: boolean) => {
		w.exit = code;
		w.ended = Date.now();
		watchStop();
		paint(ctx);
		if (!ask) return;
		try {
			if (ctx.mode === "tui") process.stdout.write("\x07"); // 터미널 벨
		} catch {}
		const where = shownPath(w.t);
		const took = ago(w.ended - w.started);
		const msg = code === 0 ? `작업이 끝났습니다: ${where} (exit 0, 지켜본 지 ${took})` : `작업이 오류로 끝났습니다: ${where} (exit ${code}, 지켜본 지 ${took})`;
		let asking = false;
		try {
			// 쉬고 있고 편집기가 비어 있을 때만 물음 (요청을 쓰는 중이면 그 입력을 가로채지 않게)
			asking = ctx.isIdle() && !(ctx.ui.getEditorText?.() || "").trim();
		} catch {}
		// 알림(info)은 잇달아 띄우면 앞의 것을 덮어쓰므로 한 번에
		note(ctx, asking ? msg : `${msg}. 결과를 pi 에게 보여 주려면 /watch 보내기`, code === 0 ? "info" : "warning");
		if (!asking) return;
		try {
			const ok = await ctx.ui.confirm("작업 끝", `${where} 의 끝부분 ${Math.min(40, w.last.length)}줄을 pi 에게 보내 결과를 정리할까요? (나중에: /watch 보내기)`);
			if (ok && WS.ctx === ctx && WS.w === w) watchSend(ctx, w, "");
		} catch {}
	};
	/** 로그를 한 번 읽어 상태를 고침. 끝났으면 알림 (ask: watchDone 참고). 어떤 오류도 밖으로 내보내지 않음 (타이머에서 부름) */
	const watchTick = async (ask = true) => {
		const ctx = WS.ctx;
		const w = WS.w;
		if (!ctx || !w || w.exit !== null || WS.busy) return;
		WS.busy = true;
		try {
			let r: Tail;
			try {
				// 중계 서버가 답하지 않아도 다음 확인은 하도록 (그 요청은 버림)
				let timer: ReturnType<typeof setTimeout> | undefined;
				const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("90초 동안 답이 없음")), 90000)));
				r = await Promise.race([readTail(w), late]).finally(() => clearTimeout(timer));
				w.error = "";
			} catch (e) {
				w.error = (e as Error).message || String(e);
				return;
			}
			if (WS.w !== w || WS.ctx !== ctx) return; // 그 사이에 끄거나 바꾸거나 세션이 끝남
			const now = Date.now();
			if (!r) {
				if (++w.miss >= 3) {
					WS.w = null;
					watchStop();
					note(ctx, `지켜보던 로그가 없어져 지켜보기를 멈췄습니다: ${shownPath(w.t)}`, "warning");
				}
				return;
			}
			w.miss = 0;
			if (r.size !== w.size) {
				if (w.size >= 0) {
					w.grew = now;
					w.idleNoted = false;
				}
				w.size = r.size;
				if (r.text !== undefined) w.last = tailLines(r.text, 40, r.fromMiddle);
			}
			const code = doneExit(w.last);
			if (code !== null) return void watchDone(ctx, w, code, ask);
			if (!w.idleNoted && now - w.grew >= IDLE_MS) {
				w.idleNoted = true;
				note(ctx, `지켜보는 로그가 ${ago(now - w.grew)}째 그대로입니다: ${shownPath(w.t)}. 끝났거나 멈췄을 수 있습니다 (/watch 끝부분 보기 · /watch 보내기 · /watch 끄기)`, "warning");
			}
		} catch {
		} finally {
			WS.busy = false;
			if (WS.ctx === ctx) paint(ctx);
		}
	};
	/** 지켜보기 시작 (하나만: 앞의 것은 멈춤). 파일이 없으면 false */
	const watchStart = async (ctx: any, path: string, auto: boolean): Promise<boolean> => {
		const t = target(path);
		const prev = WS.w;
		const now = Date.now();
		const w: Watch = { t, started: now, size: -1, grew: now, last: [], exit: null, ended: 0, idleNoted: false, miss: 0, shell: false, error: "" };
		let r: Tail;
		try {
			r = await readTail(w);
		} catch (e) {
			note(ctx, `로그를 읽지 못했습니다: ${shownPath(t)} (${(e as Error).message})`, "error");
			return false;
		}
		if (!r) {
			note(ctx, `그 로그 파일이 없습니다: ${shownPath(t)}`, auto ? "warning" : "error");
			return false;
		}
		w.size = r.size;
		w.last = tailLines(r.text || "", 40, r.fromMiddle);
		WS.w = w;
		watchArm();
		const same = prev && prev.t.abs === t.abs && prev.t.remote === t.remote;
		const was = prev && prev.exit === null && !same ? ` (앞에서 지켜보던 ${fileName(prev.t)} 는 멈춤)` : "";
		const code = doneExit(w.last);
		if (code !== null) {
			note(ctx, `이미 끝난 로그입니다 (exit ${code}): ${shownPath(t)}${was}`, "info");
			w.exit = code;
			w.ended = now;
			watchStop();
		} else note(ctx, `로그를 지켜봅니다: ${shownPath(t)}${was}. ${WATCH_MS / 1000}초마다 확인, 끝나면 벨·알림 (/watch 상태 · /watch 끄기)`, "info");
		paint(ctx);
		return true;
	};
	const watchShow = (ctx: any) => {
		const w = WS.w;
		if (!w)
			return note(
				ctx,
				"지켜보는 로그가 없습니다. /watch <로그 파일> 로 시작합니다. 긴 학습은 nohup 으로 돌리고 로그를 지켜보세요 " +
					"(kubeflow-notebook 스킬의 '오래 걸리는 작업': 그 방식으로 돌리면 저절로 지켜봄)",
				"info",
			);
		const now = Date.now();
		const state =
			w.exit !== null
				? `${w.exit === 0 ? "끝남" : `오류로 끝남 (exit ${w.exit})`}, 지켜본 시간 ${ago(w.ended - w.started)}`
				: `지켜본 지 ${ago(now - w.started)}, 마지막으로 늘어난 지 ${ago(now - w.grew)}${w.error ? `, 읽지 못함: ${w.error}` : ""}`;
		const lines = w.last.slice(-8).map((l) => "  " + (l.length > 160 ? l.slice(0, 159) + "…" : l));
		note(
			ctx,
			[`지켜보는 로그: ${shownPath(w.t)} (${w.size >= 0 ? sizeText(w.size) : "?"}, ${state})`, ...lines, "/watch 보내기 [요청] 끝부분을 pi 에게 · /watch 끄기"].join("\n"),
			"info",
		);
	};
	pi.registerCommand("watch", {
		description: "긴 학습 지켜보기: /watch <로그> 시작 (끝나면 벨·알림) · /watch 상태 · /watch 보내기 [요청] 끝부분을 pi 에게 · /watch 끄기",
		handler: async (args, ctx) => {
			WS.ctx = ctx;
			const arg = (args || "").trim();
			const [sub, ...rest] = arg.split(/\s+/);
			if (!arg) return watchShow(ctx);
			if (sub === "끄기" || sub === "stop" || sub === "off") {
				const w = WS.w;
				WS.w = null;
				watchStop();
				paint(ctx);
				return note(ctx, w ? `지켜보기를 멈췄습니다: ${shownPath(w.t)} (작업은 그대로 돕니다)` : "지켜보는 로그가 없습니다", "info");
			}
			if (sub === "보내기" || sub === "send") {
				const w = WS.w;
				if (!w) return note(ctx, "지켜보는 로그가 없습니다. /watch <로그 파일> 로 시작합니다", "warning");
				if (w.exit === null) await watchTick(false); // 지금 끝부분으로
				if (WS.w !== w) return;
				return watchSend(ctx, w, rest.join(" "));
			}
			await watchStart(ctx, arg.replace(/^["']|["']$/g, ""), false);
		},
	});
	// 스킬의 실행 방식(nohup ... ; echo "[pi-watch] <로그>")으로 돌린 작업은 저절로 지켜봄
	pi.on("tool_result", async (event: any, ctx: any) => {
		try {
			if (event?.toolName !== "bash" || !ctx?.hasUI || !Array.isArray(event.content)) return;
			const text = event.content.map((c: any) => (c?.type === "text" ? c.text : "")).join("\n");
			const p = text.includes("[pi-watch] ") ? watchMarker(text) : null;
			if (!p) return;
			WS.ctx = ctx;
			await watchStart(ctx, p, true);
		} catch {}
	});
	pi.on("session_start", async (_event: unknown, ctx: any) => {
		watchStop();
		WS.busy = false;
		WS.ctx = ctx?.hasUI ? ctx : null;
		if (!WS.ctx || !WS.w) return;
		paint(ctx);
		watchArm();
		if (WS.w.exit === null) void watchTick();
	});
	pi.on("session_shutdown", async (_event: unknown, ctx: any) => {
		watchStop();
		try {
			if (ctx?.hasUI && WS.w) ctx.ui.setStatus("watch", undefined);
		} catch {}
		WS.ctx = null;
	});

	pi.registerTool({
		name: "docs_lookup",
		label: "문서 찾기",
		description:
			"설치된 라이브러리의 설명 찾기 (인터넷 대신 지금 실행 위치에 설치된 버전에서). name 에 Python 모듈·클래스·함수 경로 (예: torch.utils.tensorboard.SummaryWriter), " +
			"query 에 찾을 말 (하위 이름·설명에서). 버전·시그니처·설명·하위 이름과 문서 폴더(~/pi-docs)에서 맞는 줄을 돌려준다",
		promptSnippet: "설치된 라이브러리의 버전·시그니처·설명과 문서 폴더(~/pi-docs) 찾기",
		promptGuidelines: [DOCS_GUIDE],
		parameters: Type.Object({
			name: Type.String({ description: "Python 모듈·클래스·함수 경로 (예: tensorboard, torch.utils.tensorboard.SummaryWriter.add_scalar)" }),
			query: Type.Optional(Type.String({ description: "찾을 말 (예: scalar smoothing). 하위 이름·설명과 문서 폴더에서 찾음" })),
		}),
		async execute(_id: string, params: any) {
			const text = await lookupDocs(String(params.name || ""), String(params.query || ""));
			return { content: [{ type: "text" as const, text }], details: undefined };
		},
	});
	let asked = 0; // 이번 요청에서 ask_user 를 부른 횟수
	pi.on("agent_start", async () => {
		asked = 0;
	});
	if (process.env.PI_SUBAGENT !== "1") {
		pi.registerTool({
			name: "ask_user",
			label: "사용자에게 묻기",
			description:
				"사용자에게 고르기 창으로 묻고 답을 받는다 (답을 받아 같은 요청에서 이어 일함). questions 에 질문 1~4개: question(물을 것과 왜 묻는지), " +
				"options(고를 것 2~6개, 각각 '이름 — 고르면 어떻게 되는지'. 없으면 글로 답을 받음), recommended(추천하는 options 의 번호, 0부터), multi(여러 개 고르기). " +
				`'${ASK_OTHER}' 은 늘 붙는다. 한 요청에 ${ASK_MAX}번까지, 이 도구를 부르는 답에는 다른 도구를 함께 넣지 않는다`,
			promptSnippet: "사용자만 정할 수 있는 것을 고르기 창으로 묻고 답을 받아 이어서 일하기",
			promptGuidelines: [ASK_GUIDE],
			parameters: Type.Object({
				questions: Type.Array(
					Type.Object({
						question: Type.String({ description: "물을 것 (왜 묻는지 짧게 포함)" }),
						options: Type.Optional(Type.Array(Type.String(), { description: "고를 것 2~6개 ('이름 — 고르면 어떻게 되는지')" })),
						recommended: Type.Optional(Type.Integer({ description: "추천하는 options 의 번호 (0부터)" })),
						multi: Type.Optional(Type.Boolean({ description: "여러 개를 고를 수 있으면 true" })),
					}),
					{ description: `질문 1~${ASK_QUESTIONS}개 (한 번에 모아서)` },
				),
			}),
			async execute(_id: string, params: any, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: any) {
				const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
				if (process.env.PI_SUBAGENT === "1") return reply("서브 에이전트는 사용자에게 직접 물을 수 없습니다.");
				const all: AskQ[] = (Array.isArray(params?.questions) ? params.questions : []).filter((q: any) => q && String(q.question ?? "").trim());
				if (!all.length) return reply("questions 에 물을 것을 주세요 (question 과 고를 것 options)");
				if (!ctx?.hasUI) return reply("이 실행 방식(화면 없음)에서는 사용자에게 물을 수 없습니다. 질문을 답에 적어 마치세요 (사용자가 다음 요청에서 답합니다)");
				if (asked >= ASK_MAX) return reply(`이번 요청에서 이미 ${ASK_MAX}번 물었습니다. 더 묻지 말고 받은 답으로 진행하거나, 남은 질문을 답에 적어 마치세요`);
				asked++;
				const qs = all.slice(0, ASK_QUESTIONS);
				const answers: string[] = [];
				for (let k = 0; k < qs.length; k++) {
					const a = await askOne(ctx, qs[k], k, qs.length, signal);
					if (a === undefined) return reply(askResult(qs, answers, true, all.length - qs.length));
					answers.push(a);
				}
				return reply(askResult(qs, answers, false, all.length - qs.length));
			},
		});
	}
	pi.registerCommand("docs", {
		description: "설치된 라이브러리의 설명 보기 (모델에게 묻지 않음): /docs <모듈[.이름]> [찾을 말]. 문서 폴더 ~/pi-docs 도 찾음",
		handler: async (args, ctx) => {
			const [name = "", ...rest] = String(args || "").trim().split(/\s+/);
			if (!name) {
				if (shown === "docs") return show(ctx, "docs", undefined);
				const dir = docsDir();
				const n = existsSync(dir) ? searchDocs(dir, []).files : -1;
				return show(ctx, "docs", [
					"── 문서 찾기 (닫기: /docs 다시 입력) ──",
					" 사용법  /docs <모듈[.이름]> [찾을 말]   예) /docs torch.utils.tensorboard.SummaryWriter scalar",
					`         지금 실행 위치(${workDir().remote ? "노트북" : "이 컴퓨터"})에 설치된 버전의 시그니처·설명·하위 이름을 봅니다. pi 도 필요할 때 docs_lookup 으로 찾습니다`,
					` 문서 폴더  ${tilde(dir)} ${n < 0 ? "(없음: 만들고 받아 둔 문서 .md·.txt·.html 를 넣으면 함께 찾음)" : `(문서 ${n}개)`}`,
				]);
			}
			ctx.ui.notify(`${name} 의 설명을 찾는 중입니다 (패키지를 불러오느라 몇 초 걸릴 수 있음)...`, "info");
			let text: string;
			try {
				text = await lookupDocs(name, rest.join(" "));
			} catch (e) {
				return ctx.ui.notify(`찾지 못했습니다: ${(e as Error).message}`, "error");
			}
			show(ctx, "docs", [`── /docs ${name}${rest.length ? ` ${rest.join(" ")}` : ""} (닫기: /docs) ──`, text]);
		},
	});

	pi.registerCommand("doctor", {
		description: isBridge()
			? "상태 요약 (버전 번호, Node, 중계 서버, 전용 창, 모델, 최근 요청, 최근 로그). 문제가 생기면 이 화면을 찍어 보내 주세요"
			: "상태 요약 (버전 번호, pi 폴더, Node). 문제가 생기면 이 화면을 찍어 보내 주세요",
		handler: async (args, ctx) => {
			if (shown === "doctor") return show(ctx, "doctor", undefined);
			const sub = String(args || "").trim();
			if (sub === "도구" || sub === "tools") {
				if (isBridge()) return show(ctx, "doctor", [`── 도구 호출 진단 (버전 ${version()}) ── 닫기: /doctor 다시 입력 또는 요청 보내기`, " Copilot 중계 서버를 쓰는 중이라 해당 없음"]);
				ctx.ui.notify("도구 호출 진단 중입니다 (최대 2분)...", "info");
				show(ctx, "doctor", await diagnoseToolCalling(ctx));
				return;
			}
			ctx.ui.notify("상태를 확인하는 중입니다 (몇 초 걸림)...", "info");
			const lines = await doctorLines();
			lines.push(doctorCompactThinkingSummary(thinkingPi));
			if (pruneToolResultsEnabled()) lines.push(doctorPruneSummary());
			if (!isBridge()) lines.push("도구 호출 진단: /doctor 도구");
			show(ctx, "doctor", lines);
		},
	});
	// 요청 때 실제로 보낸 지침: pi 0.87 은 요청 사이에 ctx.getSystemPrompt() 가 기본 지침만 돌려주고, 확장이 before_agent_start 에서 더한 것
	//  (키트 안내, jupyter 모드의 노트북 지침 파일·실행 환경 등)은 요청하는 동안만 들어 있다 (2026-11-05 156 시험: /context 에 노트북 AGENTS.md 가 없음).
	//  새 세션이면 이 확장을 새로 불러오므로 비어서 시작
	let sentPrompt = "";
	pi.on("turn_start", async (_event: unknown, ctx: any) => {
		try {
			const s = String(ctx.getSystemPrompt?.() || "");
			if (s) sentPrompt = s;
		} catch {}
	});
	pi.registerCommand("context", {
		description: "다음 요청에 들어가는 것: 지침(부분마다)·도구 설명·대화 기록이 몇 자인지. 모델에게 묻지 않음",
		handler: async (_args, ctx: any) => {
			if (shown === "context") return show(ctx, "context", undefined);
			const pending: string[] = [];
			if (!sentPrompt) {
				const G = globalThis as any;
				if (G.__piWorkDir?.remote) {
					const a = G.__piNbAgents as { path: string; chars: number } | null | undefined;
					pending.push(a ? `노트북 지침 파일 ${a.path} ${n0(a.chars)}자` : "노트북 지침 파일 (있으면)", "노트북 실행 환경 안내");
				}
				pending.push("키트 안내");
			}
			const active = new Set<string>((pi as any).getActiveTools?.() || []);
			const tools = ((pi as any).getAllTools?.() || []).filter((t: any) => !active.size || active.has(t.name));
			let messages: any[] = [];
			try {
				messages = ctx.sessionManager?.buildSessionProjection?.().messages || [];
			} catch {}
			let usage = null;
			try {
				usage = ctx.getContextUsage?.() || null;
			} catch {}
			const provider = ctx.model?.provider;
			show(ctx, "context", contextReport({ system: sentPrompt || String(ctx.getSystemPrompt?.() || ""), tools, messages, usage, provider, maxChars: relayMaxChars(provider), sent: !!sentPrompt, pending }));
		},
	});
	pi.on("agent_start", async (_event: unknown, ctx: any) => {
		if (shown && ctx.hasUI) show(ctx, shown, undefined);
	});

	// 같은 도구·같은 인자 반복 알림 (DeepSeek Harness 의 repeat-tool-reminder 를 참고해 pi 키트에 맞춤)
	let lastRepeatKey: string | null = null;
	let lastRepeatCount = 0;
	pi.on("agent_start", async () => {
		lastRepeatKey = null;
		lastRepeatCount = 0;
	});
	pi.on("tool_result", async (event: any) => {
		try {
			if (!repeatReminderEnabled()) return;
			if (!event?.toolName) return;
			const key = toolCallKey(event.toolName, event.input);
			if (key === lastRepeatKey) {
				lastRepeatCount++;
			} else {
				lastRepeatKey = key;
				lastRepeatCount = 1;
				return;
			}
			if (![3, 5, 8].includes(lastRepeatCount)) return;
			const text =
				lastRepeatCount === 3
					? "[반복 알림] 같은 도구를 같은 인자로 다시 불렀습니다. 앞 결과를 먼저 살피고, 일이 안 끝났으면 다른 방법을 쓰세요."
					: `[반복 알림] ${event.toolName} 도구를 같은 인자로 ${lastRepeatCount}회 연속 불렀습니다.\n인자: ${toolArgsPreview(event.input)}\n이 인자로 다시 부르지 말고 앞 결과를 보고 다른 접근을 하세요.`;
			const content = Array.isArray(event.content) ? [...event.content, { type: "text", text }] : [{ type: "text", text }];
			return { content };
		} catch {}
	});

	// 작은 모델 방어: 글로 샌 도구 호출 받아내기 및 생각 글 걷어내기
	let recoveredNotified = false;
	pi.on("session_start", async () => {
		recoveredNotified = false;
		resetPruneState();
	});

	// 도구 결과 줄이기: 문맥 압박 때 오래된 큰 도구 결과의 가운데를 줄임 (기본 끔, bridge.json prune_tool_results: true 로 켬)
	pi.on("context", async (event: any, ctx: any) => {
		if (!pruneToolResultsEnabled()) return;
		const result = maybePruneToolResultsForContext(event, ctx);
		return result;
	});

	pi.on("message_end", async (event: any, ctx: any) => {
		if (!smallModel()) return;
		const msg = event?.message;
		if (msg?.role !== "assistant") return;

		const active = new Set<string>((pi as any).getActiveTools?.() || []);
		const allTools = (pi as any).getAllTools?.() || [];
		const toolsList = allTools.filter((t: any) => !active.size || active.has(t.name)).map((t: any) => t.name);
		const available = toolsList.length ? new Set<string>(toolsList) : new Set(["bash", "read", "edit", "write"]);

		const res = recoverAssistantMessage(msg, available);
		if (!res.modified) return;

		if (res.recoveredCount > 0 && !recoveredNotified) {
			recoveredNotified = true;
			try {
				ctx?.ui?.notify?.("도구 호출 글을 도구로 바꿔 실행했습니다 (서버가 도구 호출을 따로 주지 않음 — /doctor 도구)", "info");
			} catch {}
		}

		return { message: res.message };
	});
}
