/**
 * 작은 모델 방어: 문맥이 차 오를 때 오래된 큰 도구 결과의 가운데를 줄인다.
 * 요약(compaction)보다 먼저, 모델 문맥 한도의 일정 비율을 넘었을 때만 동작.
 * DeepSeek Harness(dsh-compaction-tool-result-pruner)의 동작을 참고했으나
 * 코드는 독자적으로 작성함.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const PRUNE_THRESHOLD = 8192; // 줄이기 시작하는 도구 결과 글자 합
const PRUNE_HEAD = 4096; // 앞쪽으로 남기는 글자
const PRUNE_TAIL = 1024; // 끝쪽으로 남기는 글자
const DEFAULT_PRUNE_AT = 0.6; // 모델 문맥 한도의 몇 퍼센트를 넘으면 줄일지
const ESTIMATE_CHARS_PER_TOKEN = 3.5; // usage 없을 때 글자 수를 토큰으로 어림
const MIN_CHARS_PER_TOKEN = 1.2; // usage 로 잰 글자당 토큰의 범위 (이상한 값 막기)
const MAX_CHARS_PER_TOKEN = 4;
const RATIO_MIN_CHARS = 20000;
// 한 번 줄인 뒤에는 문맥이 한도의 이만큼 더 늘 때까지 새로 줄이지 않음: 새로 줄일 때마다 그 자리부터 뒤의 캐시가 버려지므로
//  (2026-11-25 Qwen3.8 실측: 새로 줄인 호출은 캐시 4,670(지침만), 아닌 호출은 2.6~3만) 줄이는 횟수를 줄임
const PRUNE_GAP = 0.2;
const PRUNE_FORCE_AT = 0.85; // 이만큼 차면 쉬는 중이어도 줄임 (pi 가 대화를 요약하기 전에)

const MARKER_PREFIX = "\n\n[… 가운데 ";
const MARKER_SUFFIX = "자를 줄였습니다 (오래된 도구 결과). 필요하면 파일을 다시 읽거나 명령을 다시 실행하세요 …]\n\n";

/** bridge.json 을 읽는다 (relay.ts 의 smallModel 과 같은 경로) */
function readBridgeConfig(): any {
	const cfgPath = process.env.PI_COPILOT_USER_CONFIG || resolve(process.env.PI_CODING_AGENT_DIR || resolve(homedir(), ".pi", "agent"), "bridge.json");
	try {
		return JSON.parse(readFileSync(cfgPath, "utf8"));
	} catch {
		return {};
	}
}

/** 도구 결과 줄이기 켜기 여부: repeat_reminder 와 같은 방식 */
export function pruneToolResultsEnabled(cfg?: any): boolean {
	let conf = cfg;
	if (conf === undefined) conf = readBridgeConfig();
	if (conf?.prune_tool_results === true) return true;
	if (conf?.prune_tool_results === false) return false;
	// 기본 끔 (2026-11-30): 2026-11-25 Qwen 긴 작업 시험에서 정답은 같고 시간은 줄지 않음 (줄일 때마다 캐시 놓침). 필요하면 true 로 켬
	return false;
}

/** 언제 줄일지 (모델 문맥 한도 대비 비율, 0~1) */
export function getPruneAt(cfg?: any): number {
	let conf = cfg;
	if (conf === undefined) conf = readBridgeConfig();
	const v = Number(conf?.prune_at);
	if (Number.isFinite(v) && v >= 0 && v <= 1) return v;
	return DEFAULT_PRUNE_AT;
}

/** 메시지 content 안의 텍스트 글자 합 (그림은 0) */
export function textCharsOf(content: any): number {
	if (!content) return 0;
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const p of content) {
		if (p?.type === "text") n += String(p.text || "").length;
	}
	return n;
}

/** 이번 호출의 문맥 토큰을 어림: 마지막 assistant 메시지의 usage(그 요청 전체 + 그 답) + 그 뒤에 붙은 메시지의 글자 수 / 글자당 토큰.
 *  usage 가 없으면 전체 글자 수 / 3.5.
 *  - pi-ai 의 usage.input 은 캐시에서 읽은 토큰을 뺀 값이라(openai-completions: prompt - cacheRead - cacheWrite)
 *    vLLM·Ollama 의 앞부분 재사용이 잘 맞을수록 작아짐 -> cacheRead·cacheWrite 를 더해야 실제 문맥 크기
 *    (2026-11-25 Qwen3.8 실측: input 279 + cacheRead 26,783 인 호출이 있었음)
 *  - 글자당 토큰은 그 usage 와 그때까지 보낸 글자 수로 잼 (로그·숫자가 많으면 3.5 가 아니라 1.6 안팎, 같은 날 실측).
 *    prunedIds 가 있으면 그 결과는 줄인 길이로 셈 (실제로 보낸 글자). 지침은 글자에 없어 비율이 조금 작게(조심스럽게) 나옴 */
export function estimateContextTokens(
	messages: any[],
	_model?: { contextWindow?: number },
	prunedIds?: Set<string>,
): { tokens: number; source: "usage" | "estimate"; charsPerToken: number } {
	const sentChars = (m: any) => {
		if (m?.role === "toolResult" && prunedIds?.has(String(m.toolCallId || ""))) {
			const p = pruneMessageContent(m.content);
			if (p) return textCharsOf(p.content);
		}
		return textCharsOf(m?.content);
	};
	const charsIn = (from: number, to: number) => {
		let chars = 0;
		for (let i = from; i < to; i++) chars += sentChars(messages[i]);
		return chars;
	};
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		const u = m?.role === "assistant" ? m?.usage : undefined;
		if (!u) continue;
		const used = (Number(u.input) || 0) + (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0) + (Number(u.output) || 0);
		if (used <= 0) continue;
		// 대화가 짧으면 지침(메시지에 없음)의 몫이 커서 비율이 틀어짐 -> 보낸 글이 RATIO_MIN_CHARS 이상일 때만 잰 비율을 씀
		const before = charsIn(0, i + 1);
		const ratio = before >= RATIO_MIN_CHARS ? Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, before / used)) : ESTIMATE_CHARS_PER_TOKEN;
		return { tokens: used + Math.round(charsIn(i + 1, messages.length) / ratio), source: "usage", charsPerToken: ratio };
	}
	return { tokens: Math.round(charsIn(0, messages.length) / ESTIMATE_CHARS_PER_TOKEN), source: "estimate", charsPerToken: ESTIMATE_CHARS_PER_TOKEN };
}

/** 모델 문맥 한도. ctx.model.contextWindow 를 우선, 없으면 추정값 */
export function resolveContextWindow(model?: { contextWindow?: number }): number {
	const cw = model?.contextWindow;
	if (typeof cw === "number" && cw > 0) return cw;
	return 128_000; // 기본값
}

/** 한 도구 결과 텍스트의 가운데를 줄인다. 이미 줄인 marker 가 있으면 그대로 둔다. */
export function pruneText(text: string): { text: string; removed: number } | null {
	if (text.length <= PRUNE_THRESHOLD) return null;
	if (text.includes(MARKER_PREFIX) && text.includes(MARKER_SUFFIX)) return null; // 이미 줄임
	const removed = Math.max(0, text.length - PRUNE_HEAD - PRUNE_TAIL);
	const marker = `${MARKER_PREFIX}${removed.toLocaleString("en-US")}${MARKER_SUFFIX}`;
	const head = text.slice(0, PRUNE_HEAD);
	const tail = text.slice(-PRUNE_TAIL);
	return { text: head + marker + tail, removed };
}

/** 한 메시지의 content 안 text 블록만 줄이고, 그림은 그대로 둔다. */
export function pruneMessageContent(content: any[]): { content: any[]; removed: number } | null {
	if (!Array.isArray(content)) return null;
	let totalBefore = 0;
	let totalAfter = 0;
	let changed = false;
	const newContent = content.map((p: any) => {
		if (p?.type !== "text") return p;
		const text = String(p.text || "");
		totalBefore += text.length;
		const pruned = pruneText(text);
		if (!pruned) {
			totalAfter += text.length;
			return p;
		}
		changed = true;
		totalAfter += pruned.text.length;
		return { ...p, text: pruned.text };
	});
	if (!changed) return null;
	return { content: newContent, removed: totalBefore - totalAfter };
}

/** toolResult 메시지들을 스캔해 오래된 것부터 줄인다.
 *  excluded: 제외할 toolCallId 집합 (최근 2개 + 이번 turn 결과).
 *  prunedIds: 이미 한 번 줄여서 계속 줄여야 할 toolCallId 집합 (inout).
 */
export function pruneToolResults(
	messages: any[],
	excluded: Set<string>,
	prunedIds: Set<string>,
	allowNew = true,
): { messages: any[]; newlyPruned: number; prunedIds: Set<string> } {
	let newlyPruned = 0;
	const out = messages.map((m: any) => {
		if (m?.role !== "toolResult") return m;
		const id = String(m.toolCallId || "");
		const mustKeep = !id || excluded.has(id) || !allowNew;
		const already = prunedIds.has(id);
		if (mustKeep && !already) return m;
		// 이미 줄인 것은 계속 줄인 채로 둔다 (mustKeep 아래도). 새로 줄일 수도 있다.
		const total = textCharsOf(m.content);
		if (total <= PRUNE_THRESHOLD && !already) return m;
		const res = pruneMessageContent(m.content);
		if (!res && !already) return m;
		if (res && !already) newlyPruned++; // 이미 줄인 것을 다시 같은 글로 줄인 것은 세지 않음
		prunedIds.add(id);
		return { ...m, content: res?.content ?? m.content };
	});
	return { messages: out, newlyPruned, prunedIds };
}

/** 이번 turn 의 toolResult 는 마지막 assistant 메시지 뒤에 오는 toolResult 들이다 */
export function findThisTurnToolResultIds(messages: any[]): Set<string> {
	const ids = new Set<string>();
	let lastAssistant = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "assistant") {
			lastAssistant = i;
			break;
		}
	}
	for (let i = lastAssistant + 1; i < messages.length; i++) {
		const m = messages[i];
		if (m?.role === "toolResult" && m.toolCallId) ids.add(String(m.toolCallId));
	}
	return ids;
}

/** 최근 N 개의 toolResult toolCallId (가장 최근 것부터) */
export function findRecentToolResultIds(messages: any[], n: number): Set<string> {
	const ids: string[] = [];
	for (let i = messages.length - 1; i >= 0 && ids.length < n; i--) {
		const m = messages[i];
		if (m?.role === "toolResult" && m.toolCallId) ids.push(String(m.toolCallId));
	}
	return new Set(ids);
}

/** 문맥이 한도 비율을 넘었는지 */
export function isUnderPressure(messages: any[], model?: { contextWindow?: number }, cfg?: any, prunedIds?: Set<string>): boolean {
	const { tokens } = estimateContextTokens(messages, model, prunedIds);
	const contextWindow = resolveContextWindow(model);
	const pruneAt = getPruneAt(cfg);
	return tokens >= contextWindow * pruneAt;
}

/** 세션 동안 유지하는 상태. nextAt: 이 토큰 수가 되기 전에는 새로 줄이지 않음 (마지막으로 줄인 뒤 + 한도의 PRUNE_GAP) */
type PruneState = {
	prunedIds: Set<string>;
	didNotify: boolean;
	totalPruned: number;
	events: number;
	nextAt: number;
};

let globalPruneState: PruneState | null = null;

export function getPruneState(): PruneState {
	if (!globalPruneState) resetPruneState();
	return globalPruneState as PruneState;
}

export function resetPruneState() {
	globalPruneState = { prunedIds: new Set(), didNotify: false, totalPruned: 0, events: 0, nextAt: 0 };
}

/** 보낼 글자 합 (prunedIds 의 결과는 줄인 길이로) */
function sentTotal(messages: any[], prunedIds: Set<string>): number {
	let n = 0;
	for (const m of messages) {
		const p = m?.role === "toolResult" && prunedIds.has(String(m.toolCallId || "")) ? pruneMessageContent(m.content) : null;
		n += textCharsOf(p ? p.content : m?.content);
	}
	return n;
}

/** context 이벤트에서 메시지를 줄인다. 반환: { messages } */
export function maybePruneToolResultsForContext(
	event: { messages: any[] },
	ctx: { model?: { contextWindow?: number }; ui?: { notify?: (msg: string, level?: string) => void; setStatus?: (id: string, text?: string) => void } } | null,
	cfg?: any,
): { messages: any[] } {
	const messages = event?.messages;
	if (!Array.isArray(messages) || messages.length === 0) return { messages };
	if (!pruneToolResultsEnabled(cfg)) return { messages };

	const state = getPruneState();
	// 압박 아래로 내려가도 이미 줄인 것은 계속 줄인 채로 보냄 (줄이면 다음 usage 가 작아져 압박이 풀림 ->
	//  여기서 그냥 돌아가면 호출마다 줄였다 풀었다 하며 앞부분 재사용이 매번 깨짐).
	// 새로 줄이는 것은: 한도의 prune_at 을 넘었고, 지난번에 줄인 뒤 한도의 PRUNE_GAP 만큼 더 늘었을 때 (또는 PRUNE_FORCE_AT 을 넘었을 때).
	//  새로 줄이면 그 자리부터 뒤의 캐시가 버려지므로, 차례마다 하나씩이 아니라 가끔 한꺼번에 줄임
	const cw = resolveContextWindow(ctx?.model);
	const est = estimateContextTokens(messages, ctx?.model, state.prunedIds);
	const over = est.tokens >= cw * getPruneAt(cfg);
	const allowNew = over && (est.tokens >= state.nextAt || est.tokens >= cw * PRUNE_FORCE_AT);
	if (!allowNew && state.prunedIds.size === 0) return { messages };

	// 이번 turn 결과와 가장 최근 2개는 새로 줄이지 않음
	const thisTurnIds = findThisTurnToolResultIds(messages);
	const recentIds = findRecentToolResultIds(messages, 2);
	const excluded = new Set([...thisTurnIds, ...recentIds]);

	const charsBefore = allowNew ? sentTotal(messages, state.prunedIds) : 0;
	const { messages: out, newlyPruned, prunedIds } = pruneToolResults(messages, excluded, state.prunedIds, allowNew);
	state.prunedIds = prunedIds;
	state.totalPruned += newlyPruned;
	if (newlyPruned > 0) {
		state.events++;
		let charsAfter = 0;
		for (const m of out) charsAfter += textCharsOf(m?.content);
		const after = est.tokens - Math.round(Math.max(0, charsBefore - charsAfter) / est.charsPerToken);
		state.nextAt = after + cw * PRUNE_GAP;
	}

	if (newlyPruned > 0 && !state.didNotify) {
		state.didNotify = true;
		const msg = `도구 결과 줄이기: 오래된 큰 결과 ${newlyPruned}개를 줄였습니다 (한 번만 알림).`;
		try {
			ctx?.ui?.notify?.(msg, "info");
		} catch {
			try {
				ctx?.ui?.setStatus?.("prune-tool-results", msg);
			} catch {}
		}
	}

	return { messages: out };
}

/** /doctor 화면에 들어갈 한 줄 */
export function doctorPruneSummary(cfg?: any, totalPruned?: number): string {
	const enabled = pruneToolResultsEnabled(cfg);
	const at = getPruneAt(cfg);
	const pct = Math.round(at * 100);
	const count = totalPruned ?? getPruneState().totalPruned;
	const events = totalPruned === undefined ? getPruneState().events : undefined;
	return `도구 결과 줄이기: ${enabled ? "켬" : "끔"} (압박 ${pct}%, 문턱 ${PRUNE_THRESHOLD.toLocaleString("en-US")}자, 지금까지 ${count}개${events ? `·${events}번에 나눠` : ""})`;
}
