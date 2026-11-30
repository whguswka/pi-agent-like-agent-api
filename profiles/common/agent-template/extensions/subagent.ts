/**
 * 서브 에이전트 도구 (subagent)
 *
 * 독립된 별도 문맥(새 pi 프로세스)에 하위 작업을 맡겨 주 세션의 문맥 오염과
 * 잦은 문맥 정리(compaction)를 방어한다.
 *
 * - single: { agent: "scout"|"worker", task: "..." }
 * - parallel: { tasks: [{ agent: "...", task: "..." }, ...] }
 * - 자식 프로세스는 bin/pi --mode json -p --no-session 으로 실행
 * - 환경 변수 PI_SUBAGENT=1 로 재귀 및 사용자 확인(confirm/select/input), 작업판·위키 쓰기, todo 강제 비활성화
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	getAgentDir,
	getMarkdownTheme,
	parseFrontmatter,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { subagentEnabled } from "./lib/relay.ts";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	filePath: string;
}

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface SingleResult {
	agent: string;
	task: string;
	exitCode: number; // -1 = 실행 중
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	outputFilePath?: string;
	finalText?: string;
	step?: number;
}

export interface SubagentDetails {
	mode: "single" | "parallel";
	results: SingleResult[];
}

/** bridge.json 설정 읽기 */
function readBridgeConfig(): any {
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	const cfgPath = process.env.PI_COPILOT_USER_CONFIG || path.join(agentDir, "bridge.json");
	try {
		return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
	} catch {
		return {};
	}
}

/** 병렬 동시 실행 한도: bridge.json subagent_parallel, 기본 2 */
export function getSubagentParallel(cfg?: any): number {
	const conf = cfg !== undefined ? cfg : readBridgeConfig();
	const val = conf?.subagent_parallel;
	if (typeof val === "number" && val > 0) return Math.min(val, 8);
	return 2;
}

/** 타임아웃(밀리초): bridge.json subagent_timeout_minutes, 기본 20분 */
export function getSubagentTimeoutMs(cfg?: any): number {
	const conf = cfg !== undefined ? cfg : readBridgeConfig();
	const val = conf?.subagent_timeout_minutes;
	const minutes = typeof val === "number" && val > 0 ? val : 20;
	return minutes * 60 * 1000;
}

/** 프론트매터 tools 파싱 */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

/** 에이전트 목록 불러오기 (프로젝트 폴더의 .pi/agents 는 읽지 않음 — 신뢰 확인 문제) */
export function discoverAgents(): AgentConfig[] {
	const userDir = path.join(getAgentDir(), "agents");
	const templateDir = path.join(
		process.env.PI_KIT_HOME || path.join(os.homedir(), "tools", "pi"),
		"profiles",
		"common",
		"agent-template",
		"agents",
	);

	const dirsToSearch = [userDir];
	if (fs.existsSync(templateDir) && templateDir !== userDir) {
		dirsToSearch.push(templateDir);
	}

	const agentMap = new Map<string, AgentConfig>();

	for (const dir of dirsToSearch) {
		if (!fs.existsSync(dir)) continue;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			if (!entry.name.endsWith(".md")) continue;
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;

			const filePath = path.join(dir, entry.name);
			let content: string;
			try {
				content = fs.readFileSync(filePath, "utf-8");
			} catch {
				continue;
			}

			const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
			if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
				continue;
			}

			// 먼저 발견된 것 우선 (userDir 우선)
			if (!agentMap.has(frontmatter.name)) {
				agentMap.set(frontmatter.name, {
					name: frontmatter.name,
					description: frontmatter.description,
					tools: parseToolList(frontmatter.tools),
					model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
					systemPrompt: body,
					filePath,
				});
			}
		}
	}

	return Array.from(agentMap.values());
}

/** 키트의 bin/pi 위치 찾기 */
export function findPiBin(): string {
	const kitHome = process.env.PI_KIT_HOME || "";
	if (kitHome) {
		const candidate = path.join(kitHome, "bin", "pi");
		if (fs.existsSync(candidate)) return candidate;
	}
	const defaultHome = path.join(os.homedir(), "tools", "pi");
	const candidate2 = path.join(defaultHome, "bin", "pi");
	if (fs.existsSync(candidate2)) return candidate2;

	const cwdCandidate = path.join(process.cwd(), "bin", "pi");
	if (fs.existsSync(cwdCandidate)) return cwdCandidate;

	return "pi";
}

/** 세션 폴더 찾기 */
export function getSessionDir(ctx: any): string {
	if (ctx?.sessionManager?.getSessionDir) {
		try {
			const dir = ctx.sessionManager.getSessionDir();
			if (dir && typeof dir === "string") return dir;
		} catch {}
	}
	if (ctx?.sessionManager?.getSessionFile) {
		try {
			const file = ctx.sessionManager.getSessionFile();
			if (file && typeof file === "string") return path.dirname(file);
		} catch {}
	}
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	return path.join(agentDir, "sessions");
}

/** 텍스트의 마지막 N줄 반환 */
export function getLastLines(text: string, count = 20): string {
	if (!text) return "";
	const lines = text.replace(/\r/g, "").split("\n");
	return lines.slice(-count).join("\n").trim();
}

/** 메시지 목록에서 최종 assistant 텍스트 추출 */
export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (part.type === "text" && typeof part.text === "string") return part.text;
			}
		}
	}
	return "";
}

/** 프로세스가 살아있는지 확인 */
function isProcessAlive(pid?: number): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** 임시 시스템 프롬프트 파일 저장 */
async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

/** 실패 결과인지 판정 */
export function isFailedResult(result: SingleResult): boolean {
	return (
		result.exitCode !== 0 ||
		result.stopReason === "error" ||
		result.stopReason === "aborted" ||
		result.stopReason === "timeout" ||
		Boolean(result.errorMessage)
	);
}

/** 단일 결과 포맷팅: 최종 답(4000자 상한), 성공/실패, 실패면 종료 코드와 stderr 끝 20줄, 출력 파일 경로 */
export function formatResultOutput(result: SingleResult): string {
	const lines: string[] = [];
	const failed = isFailedResult(result);

	if (failed) {
		lines.push(`상태: 실패 (종료 코드: ${result.exitCode})`);
		if (result.stopReason) lines.push(`중단 사유: ${result.stopReason}`);
		if (result.errorMessage) lines.push(`오류 메시지: ${result.errorMessage}`);
		const stderrTail = getLastLines(result.stderr, 20);
		if (stderrTail) {
			lines.push(`\n[stderr 끝부분]\n${stderrTail}`);
		}
		const out = result.finalText || getFinalOutput(result.messages);
		if (out) {
			const capped = out.length > 4000 ? `${out.slice(0, 4000)}\n\n[출력 4000자 초과로 잘림]` : out;
			lines.push(`\n[부분 출력]\n${capped}`);
		}
	} else {
		lines.push("상태: 성공");
		const out = result.finalText || getFinalOutput(result.messages) || "(출력 없음)";
		const capped = out.length > 4000 ? `${out.slice(0, 4000)}\n\n[출력 4000자 초과로 잘림]` : out;
		lines.push(`\n${capped}`);
	}

	if (result.outputFilePath) {
		lines.push(`\n[전체 출력 파일: ${result.outputFilePath}]`);
	}

	return lines.join("\n").trim();
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

/** 단일 에이전트 실행 */
export async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	sessionDir: string,
	timeoutMs: number,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "없음";
		const res: SingleResult = {
			agent: agentName,
			task,
			exitCode: 1,
			messages: [],
			stderr: `알 수 없는 에이전트: "${agentName}". 사용 가능한 에이전트: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
		return res;
	}

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const model = agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (!agent.model && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) {
		args.push("--tools", agent.tools.join(","));
	}

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	// 버그 1 해결: 아직 도는 작업은 exitCode: -1 로 초기화 (완료로 보이지 않음)
	const currentResult: SingleResult = {
		agent: agentName,
		task,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};

	// 전체 출력 파일 준비
	try {
		fs.mkdirSync(sessionDir, { recursive: true });
	} catch {}
	const rand = Math.random().toString(36).slice(2, 8);
	const outFileName = `subagent-${agentName}-${Date.now()}-${rand}.log`;
	const outputFilePath = path.join(sessionDir, outFileName);
	currentResult.outputFilePath = outputFilePath;

	let rawOutputBuffer = "";

	const emitUpdate = () => {
		if (onUpdate) {
			const partialText = getFinalOutput(currentResult.messages);
			onUpdate({
				content: [{ type: "text", text: partialText ? `(실행 중...)\n${partialText}` : "(실행 중...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);

		let wasAborted = false;
		let wasTimedOut = false;
		const piCmd = findPiBin();

		const exitCode = await new Promise<number>((resolveExit) => {
			const env = { ...process.env, PI_SUBAGENT: "1" };
			// bin/pi 는 마지막에 exec node 라 pid 가 곧 pi. 자식 pi 가 돌린 명령(손자)까지 멈추도록 Linux 에서는 새 프로세스 그룹으로 띄워 그룹째 끔
			const group = process.platform !== "win32";
			const proc = spawn(piCmd, args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env,
				detached: group,
			});
			const signalProc = (sig: NodeJS.Signals) => {
				try {
					if (group && proc.pid) process.kill(-proc.pid, sig);
					else proc.kill(sig);
				} catch {}
			};

			let lineBuffer = "";
			let procClosed = false;

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					rawOutputBuffer += line + "\n";
					return;
				}
				// 기록 파일에는 스트리밍 조각(message_update)·명령 중간 출력(tool_execution_update)을 넣지 않음:
				//  긴 명령은 중간 출력을 누적해 여러 번 보내 기록이 수백 MB 로 커질 수 있음. 끝난 메시지·결과만 남긴다
				if (event.type !== "message_update" && event.type !== "tool_execution_update") rawOutputBuffer += line + "\n";

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						// 마지막 답의 오류만 남김: pi 가 다시 시도해 성공하면 앞 답의 오류("Request timed out." 등)는 지움
						//  (2026-11-26 Qwen 시험: 첫 요청이 시간 초과 뒤 다시 시도로 끝까지 했는데 '실패' 로 보고됨)
						currentResult.errorMessage = msg.errorMessage || undefined;
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};

			proc.stdout?.on("data", (data) => {
				const str = data.toString();
				lineBuffer += str;
				const lines = lineBuffer.split("\n");
				lineBuffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr?.on("data", (data) => {
				const str = data.toString();
				currentResult.stderr = (currentResult.stderr + str).slice(-65536); // 진단은 끝 20줄만 쓰므로 끝부분만 들고 있음
				rawOutputBuffer += `[stderr] ${str}`;
			});

			// 타임아웃 감시 및 버그 3 해결: SIGTERM 후 살아있으면 SIGKILL
			let timeoutTimer: NodeJS.Timeout | null = null;
			let killTimer: NodeJS.Timeout | null = null;

			const killProcessSafely = (reason: "abort" | "timeout") => {
				if (procClosed) return;
				if (reason === "abort") wasAborted = true;
				if (reason === "timeout") wasTimedOut = true;

				signalProc("SIGTERM");

				// 'close' 는 손자까지 출력 파이프를 닫아야 오므로, 그때까지 안 왔으면 그룹째 SIGKILL
				killTimer = setTimeout(() => {
					if (!procClosed && (group || isProcessAlive(proc.pid))) signalProc("SIGKILL");
				}, 3000);
			};

			if (timeoutMs > 0) {
				timeoutTimer = setTimeout(() => {
					killProcessSafely("timeout");
				}, timeoutMs);
			}

			if (signal) {
				if (signal.aborted) killProcessSafely("abort");
				else {
					signal.addEventListener("abort", () => killProcessSafely("abort"), { once: true });
				}
			}

			proc.on("close", (code) => {
				procClosed = true;
				if (timeoutTimer) clearTimeout(timeoutTimer);
				if (killTimer) clearTimeout(killTimer);
				if (lineBuffer.trim()) processLine(lineBuffer);
				resolveExit(code ?? (wasTimedOut ? 124 : wasAborted ? 130 : 0));
			});

			proc.on("error", (err) => {
				procClosed = true;
				if (timeoutTimer) clearTimeout(timeoutTimer);
				if (killTimer) clearTimeout(killTimer);
				currentResult.stderr += `\n프로세스 실행 실패: ${err.message}`;
				resolveExit(1);
			});
		});

		// 프로세스 완료 후 exitCode 설정
		currentResult.exitCode = exitCode;
		currentResult.finalText = getFinalOutput(currentResult.messages);

		if (wasTimedOut) {
			currentResult.stopReason = "timeout";
			currentResult.stderr += `\n(지정한 시간 한도 ${Math.round(timeoutMs / 60000)}분을 초과하여 중단됨)`;
		} else if (wasAborted) {
			currentResult.stopReason = "aborted";
			currentResult.stderr += "\n(사용자에 의해 중단됨)";
		}

		// 전체 출력을 세션 폴더 파일에 기록
		try {
			fs.writeFileSync(outputFilePath, rawOutputBuffer, "utf-8");
		} catch {}

		// 끝난 결과에는 자식의 대화 전체를 들고 있지 않음: 도구 결과의 details 는 부모 세션 파일에 저장되므로,
		//  자식 대화가 그대로 쌓이면 세션 파일이 커짐. 화면·요약은 finalText 를 쓰고, 전체는 위 기록 파일에 있음
		currentResult.messages = [];
		return currentResult;
	} finally {
		if (tmpPromptPath) {
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {}
		}
		if (tmpPromptDir) {
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {}
		}
	}
}

/** 동시성 제한 매핑 */
async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "호출할 서브 에이전트 이름 ('scout' 또는 'worker')" }),
	task: Type.String({ description: "서브 에이전트에 맡길 작업 내용" }),
	cwd: Type.Optional(Type.String({ description: "작업을 수행할 작업 디렉터리 (기본: 현재 폴더)" })),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "호출할 에이전트 이름 (single 모드: 'scout' 또는 'worker')" })),
	task: Type.Optional(Type.String({ description: "위임할 작업 내용 (single 모드)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "병렬 실행할 {agent, task} 목록 (parallel 모드)" })),
	cwd: Type.Optional(Type.String({ description: "작업 디렉터리 (single 모드)" })),
});

const MAX_PARALLEL_TASKS = 8; // 한 번의 parallel 호출에 받는 작업 수 (동시에 도는 수는 subagent_parallel)

export default function (pi: ExtensionAPI) {
	// 자식 프로세스일 때: 서브 에이전트 도구 자체 비활성화 (재귀 금지)
	if (process.env.PI_SUBAGENT === "1") return;

	// 켜기 조건: bridge.json subagent, 없으면 smallModel()
	if (!subagentEnabled()) return;
	// Windows 는 아직 안 됨: bin/pi 가 bash 스크립트라 shell 없이 띄울 수 없고, PowerShell 의 bash 는 WSL 일 수 있음.
	//  API 키트(Linux 의 code-server) 용이라 켜 두어도 도구를 등록하지 않는다 (PC 키트는 기본 꺼짐)
	if (process.platform === "win32" && process.env.PI_SUBAGENT_WIN !== "1") return;

	const tool: any = {
		name: "subagent",
		label: "Subagent",
		description: [
			"독립된 별도 문맥(새 pi 프로세스)에 하위 작업을 맡겨 주 세션의 문맥을 보호합니다.",
			"여러 파일을 훑는 조사(scout), 오류 원인 찾기처럼 길어질 곁길, 다른 단계와 독립된 하위 단계에 사용합니다.",
			"짧고 단순한 작업은 직접 수행하세요.",
			"모드: single (agent + task), parallel (tasks: [{agent, task}, ...]).",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const agents = discoverAgents();
			const sessionDir = getSessionDir(ctx);
			const parallelLimit = getSubagentParallel();
			const timeoutMs = getSubagentTimeoutMs();

			const hasTasks = Array.isArray(params.tasks) && params.tasks.length > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					results,
				});

			if (modeCount !== 1) {
				const available = agents.map((a) => a.name).join(", ") || "없음";
				return {
					content: [
						{
							type: "text",
							text: `잘못된 인자입니다. single (agent + task) 또는 parallel (tasks) 중 하나만 지정하세요.\n사용 가능한 에이전트: ${available}`,
						},
					],
					details: makeDetails("single")([]),
					isError: true,
				};
			}

			if (hasTasks && params.tasks && params.tasks.length > MAX_PARALLEL_TASKS) {
				return {
					content: [{ type: "text", text: `parallel 작업이 너무 많습니다 (${params.tasks.length}개). 한 번에 ${MAX_PARALLEL_TASKS}개까지 주세요.` }],
					details: makeDetails("parallel")([]),
					isError: true,
				};
			}

			// Parallel 모드
			if (hasTasks && params.tasks) {
				const allResults: SingleResult[] = new Array(params.tasks.length);
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						task: params.tasks[i].task,
						exitCode: -1,
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `서브 에이전트 병렬 실행: ${done}/${allResults.length} 완료, ${running} 진행 중...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, parallelLimit, async (t, index) => {
					const res = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						t.agent,
						t.task,
						t.cwd,
						undefined,
						signal,
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
						sessionDir,
						timeoutMs,
					);
					allResults[index] = res;
					emitParallelUpdate();
					return res;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const hasFail = successCount < results.length;
				const summaries = results.map((r) => {
					const formatted = formatResultOutput(r);
					return `### [${r.agent}] ${isFailedResult(r) ? "실패" : "성공"}\n${formatted}`;
				});

				return {
					content: [
						{
							type: "text",
							text: `서브 에이전트 병렬 실행 결과: ${successCount}/${results.length} 성공\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
					isError: hasFail,
				};
			}

			// Single 모드
			if (params.agent && params.task) {
				const result = await runSingleAgent(
					ctx.cwd,
					dispatchDefaults,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					sessionDir,
					timeoutMs,
				);

				const failed = isFailedResult(result);
				const formattedText = formatResultOutput(result);

				return {
					content: [{ type: "text", text: formattedText }],
					details: makeDetails("single")([result]),
					isError: failed,
				};
			}

			return {
				content: [{ type: "text", text: "실행할 작업을 지정하세요." }],
				details: makeDetails("single")([]),
				isError: true,
			};
		},

		renderCall(args, theme) {
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length}개 작업)`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... 외 ${args.tasks.length - 3}개`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", agentName);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(결과 없음)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isRunning = r.exitCode === -1;
				const isFailed = !isRunning && isFailedResult(r);
				const icon = isRunning ? theme.fg("warning", "⏳") : isFailed ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const finalOutput = r.finalText || getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}`;
					if (isRunning) header += ` ${theme.fg("warning", "[진행 중]")}`;
					else if (isFailed) header += ` ${theme.fg("error", `[실패: 코드 ${r.exitCode}]`)}`;
					else header += ` ${theme.fg("success", "[성공]")}`;
					container.addChild(new Text(header, 0, 0));

					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── 작업 ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));

					if (r.stderr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("muted", "─── stderr ───"), 0, 0));
						container.addChild(new Text(theme.fg("error", getLastLines(r.stderr, 20)), 0, 0));
					}

					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── 출력 ───"), 0, 0));
					if (finalOutput) {
						container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
					} else {
						container.addChild(new Text(theme.fg("muted", isRunning ? "(실행 중...)" : "(출력 없음)"), 0, 0));
					}

					if (r.outputFilePath) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `로그 파일: ${r.outputFilePath}`), 0, 0));
					}
					return container;
				}

				// 축약 뷰
				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}`;
				if (isRunning) text += ` ${theme.fg("warning", "(실행 중...)")}`;
				else if (isFailed) text += ` ${theme.fg("error", `(실패: 코드 ${r.exitCode})`)}`;
				else text += ` ${theme.fg("success", "(성공)")}`;

				if (isFailed && r.stderr) {
					text += `\n${theme.fg("error", getLastLines(r.stderr, 3))}`;
				} else if (finalOutput) {
					const preview = finalOutput.split("\n").slice(0, 3).join("\n");
					text += `\n${theme.fg("toolOutput", preview)}`;
				}
				if (r.outputFilePath) {
					text += `\n${theme.fg("dim", `로그: ${r.outputFilePath}`)}`;
				}
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				const isRunning = running > 0;
				const icon = isRunning ? theme.fg("warning", "⏳") : failCount > 0 ? theme.fg("warning", "◐") : theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} 완료, ${running} 진행 중`
					: `${successCount}/${details.results.length} 성공`;

				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon = r.exitCode === -1 ? theme.fg("warning", "⏳") : isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
					text += `\n  ${rIcon} ${theme.fg("accent", r.agent)}: ${r.task.slice(0, 30)}`;
				}
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(결과 없음)", 0, 0);
		},
	};
	// pi 0.87.1 은 execute 가 돌려준 isError 를 보지 않고 던진 오류만 오류 결과로 친다 (agent-loop executePreparedToolCall).
	//  그래서 실패(자식 실패·잘못된 인자)는 같은 글로 던진다: 그래야 주 세션의 곁길 알림 등이 오류로 본다 (2026-11-26 Qwen 시험에서 확인)
	const run = tool.execute;
	tool.execute = async (...a: any[]) => {
		const res = await run(...a);
		if (res?.isError) throw new Error((res.content || []).map((c: any) => c?.text || "").join("\n") || "서브 에이전트 실패");
		return res;
	};
	pi.registerTool(tool);
}
