/**
 * 작은 모델 방어 (Qwen3.8-27B 등): 곁길 알림 (detour reminder).
 * 작업 중 도구 오류(isError, 비정상 exitCode, Traceback 등)를 만난 뒤 오류 해결에 매몰되어
 * 원래 요청과 진행 중인 단계를 잊고 다른 방향으로 빠지는 것을 방어한다.
 *
 * - 곁길 시작: 도구 결과가 오류일 때 시작 (이미 곁길 중이면 시작점은 유지).
 * - 세기: 곁길 시작 뒤 도구 호출 수. todo 도구를 부르거나 새 사용자 요청 시 리셋.
 * - 알림: 6번째, 12번째, 20번째 도구 결과 끝에 덧붙임 (막지 않음).
 * - 켜기 조건: bridge.json detour_reminder 설정, 없으면 smallModel().
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { smallModel, subagentEnabled } from "./relay.ts";

function readBridgeConfig(): any {
	const cfgPath =
		process.env.PI_COPILOT_USER_CONFIG ||
		resolve(process.env.PI_CODING_AGENT_DIR || resolve(homedir(), ".pi", "agent"), "bridge.json");
	try {
		return JSON.parse(readFileSync(cfgPath, "utf8"));
	} catch {
		return {};
	}
}

/** 곁길 알림 켜기 여부: bridge.json detour_reminder 가 true/false 면 따르고, 없으면 smallModel() 을 따름 */
export function detourReminderEnabled(cfg?: any): boolean {
	let conf = cfg;
	if (conf === undefined) conf = readBridgeConfig();
	if (conf?.detour_reminder === true) return true;
	if (conf?.detour_reminder === false) return false;
	return smallModel(conf);
}

export const cut = (s: string, n = 120) => (s.length > n ? s.slice(0, n) + "…" : s);

/** content 에서 텍스트 추출 */
export function extractTextFromContent(content: any): string {
	if (!content) return "";
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((c: any) => {
				if (typeof c === "string") return c;
				if (c?.type === "text" && typeof c.text === "string") return c.text;
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

/** 도구 결과가 오류인지 판정 (isError, exitCode != 0, Traceback, aborted, timed out 등) */
export function isToolResultError(event: any): boolean {
	if (!event) return false;
	if (event.isError === true) return true;
	if (event.details?.exitCode !== undefined && event.details.exitCode !== 0) return true;
	if (event.details?.error) return true;
	// 글자 검사는 명령 실행 결과에만: read 로 Traceback 이 적힌 로그를 읽는 것은 오류가 아님
	if (event.toolName !== "bash" && event.toolName !== "powershell") return false;
	const text = extractTextFromContent(event.content);
	if (text) {
		if (text.includes("Traceback (most recent call last):")) return true;
		if (/Command exited with code [1-9]/.test(text)) return true;
		if (/Command exited with code -/.test(text)) return true;
		if (text.includes("Command aborted") || text.includes("Command timed out")) return true;
	}
	return false;
}

/** 오류 첫 줄 추출 (최대 cap자, 기본 120자) */
export function extractFirstErrorLine(event: any, cap = 120): string {
	if (!event) return "";
	const text = extractTextFromContent(event.content);
	if (!text) {
		if (typeof event.details?.error === "string") {
			const line = event.details.error.replace(/\r/g, "").split("\n").map((l: string) => l.trim()).find(Boolean) || "";
			return cut(line, cap);
		}
		if (event.isError) return "도구 오류";
		return "";
	}
	const lines = text
		.replace(/\r/g, "")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (!lines.length) return "도구 오류";
	// Traceback 이면 첫 줄("Traceback (most recent call last):")이 아니라 실제 오류 줄(TypeError: … 등, 보통 마지막)을 씀
	//  (2026-11-25 Qwen 시험: 알림에 첫 줄만 들어가 무슨 오류인지 빠졌음)
	const errLine = (l: string) => /^[\w.]*(Error|Exception|Exit)\b[^:]*:/.test(l) || /^[\w.]+Error$/.test(l);
	if (lines.some((l) => l.includes("Traceback (most recent call last):"))) {
		const last = [...lines].reverse().find(errLine);
		if (last) return cut(last, cap);
	}
	return cut(lines.find(errLine) || lines[0], cap);
}

/** 요청 첫 줄 추출 (최대 cap자, 기본 120자) */
export function extractFirstRequestLine(request: string, cap = 120): string {
	if (!request) return "";
	const lines = String(request)
		.replace(/\r/g, "")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.length ? cut(lines[0], cap) : "";
}

export type StepInfo = {
	stepNo: string;
	totalSteps: number;
	stepTitle: string;
	stepRef: string;
	itemText: string;
};

/** 작업의 진행 중([~]) 단계 또는 남은 첫 단계 정보 추출 */
export function getStepInfo(task: any): StepInfo | null {
	const items = task?.items;
	if (!Array.isArray(items) || items.length === 0) return null;

	// 할 일 목록에서 하는 중([~]) 단계, 없으면 남은 첫 단계
	const targetItem = items.find((it: any) => it.status === "doing") || items.find((it: any) => it.status !== "done");
	if (!targetItem) return null;

	const tops = items.filter((it: any) => it.level === 0);
	const totalSteps = tops.length || items.length;

	let stepNo = "";
	let stepRef = "";

	if (targetItem.level === 0) {
		const topIdx = tops.indexOf(targetItem);
		const no = topIdx >= 0 ? topIdx + 1 : items.indexOf(targetItem) + 1;
		stepNo = String(no);
		stepRef = `${stepNo}단계`;
	} else {
		const idx = items.indexOf(targetItem);
		let curTop = 0;
		for (let i = 0; i <= idx; i++) {
			if (items[i].level === 0) curTop++;
		}
		stepNo = `${curTop || 1}`;
		stepRef = `${stepNo}단계`;
	}

	const stepTitle = `'${stepNo}/${totalSteps} 단계: ${targetItem.text}'`;
	return {
		stepNo,
		totalSteps,
		stepTitle,
		stepRef,
		itemText: targetItem.text,
	};
}

/** 곁길 알림 텍스트 생성 (6, 12, 20번째에만 생성) */
export function formatDetourReminder(
	count: number,
	stepInfo: StepInfo | null,
	originalRequest: string,
	errorLine: string,
): string {
	if (count !== 6 && count !== 12 && count !== 20) return "";

	const err = errorLine ? cut(errorLine, 120) : "도구 오류";
	const req = originalRequest ? extractFirstRequestLine(originalRequest, 120) : "";
	const reqPart = req ? ` 원래 요청: "${req}".` : "";

	if (count === 6) {
		if (stepInfo) {
			return `[곁길 알림] ${stepInfo.stepTitle} 을 하다가 오류(${err})를 만나 도구를 6번 썼습니다.${reqPart} 이 오류를 고쳐야 ${stepInfo.stepRef}를 할 수 있으면 계속하고, 끝나면 ${stepInfo.stepRef}로 돌아가세요. 꼭 필요하지 않거나 길어지면 todo 에 하위 단계로 적어 두고 원래 단계부터 끝내세요.`;
		}
		return `[곁길 알림] 오류(${err})를 만나 도구를 6번 썼습니다.${reqPart} 이 오류를 고쳐야 원래 요청을 해결할 수 있으면 계속하고, 끝나면 원래 작업으로 돌아가세요. 꼭 필요하지 않거나 길어지면 todo 로 할 일 목록을 만들고 원래 요청부터 끝내세요.`;
	}

	const subMsg = subagentEnabled() ? " 길어지는 조사나 오류 원인 찾기는 subagent 로 맡길 수 있습니다." : "";

	if (count === 12) {
		if (stepInfo) {
			return `[곁길 알림] ${stepInfo.stepTitle} 을 하다가 오류(${err})를 만나 도구를 12번 썼습니다.${reqPart} 곁길이 길어졌으니 지금 todo 로 목록 전체를 다시 보내 지금 어디인지 정하고 원래 단계로 돌아가세요.${subMsg}`;
		}
		return `[곁길 알림] 오류(${err})를 만나 도구를 12번 썼습니다.${reqPart} 곁길이 길어졌으니 지금 todo 로 목록 전체를 다시 보내 지금 어디인지 정하고 원래 작업으로 돌아가세요.${subMsg}`;
	}

	if (count === 20) {
		if (stepInfo) {
			return `[곁길 알림] ${stepInfo.stepTitle} 을 하다가 오류(${err})를 만나 도구를 20번 썼습니다.${reqPart} 곁길이 너무 길어졌습니다. 지금 todo 로 목록 전체를 다시 보내 지금 어디인지 정하고 원래 단계로 돌아가세요.${subMsg}`;
		}
		return `[곁길 알림] 오류(${err})를 만나 도구를 20번 썼습니다.${reqPart} 곁길이 너무 길어졌습니다. 지금 todo 로 목록 전체를 다시 보내 지금 어디인지 정하고 원래 작업으로 돌아가세요.${subMsg}`;
	}

	return "";
}

/** 곁길 상태 추적기 */
export class DetourTracker {
	active = false;
	count = 0;
	errorLine = "";
	stepInfo: StepInfo | null = null;
	request = "";

	reset() {
		this.active = false;
		this.count = 0;
		this.errorLine = "";
		this.stepInfo = null;
		this.request = "";
	}

	/**
	 * 도구 결과 이벤트 처리.
	 * 곁길 알림을 붙여야 하면 텍스트 반환, 아니면 null 반환.
	 */
	onToolResult(event: any, curTask: any, lastReq: string): string | null {
		const toolName = event?.toolName;
		if (toolName === "todo") {
			// todo 도구를 부르면 0으로 되돌리고 곁길 종료
			this.reset();
			return null;
		}

		if (!this.active) {
			if (isToolResultError(event)) {
				// 곁길 시작: 시작점 기록. 오류가 발생한 바로 그 도구 결과에는 알림을 붙이지 않음 (카운트 0)
				this.active = true;
				this.count = 0;
				this.errorLine = extractFirstErrorLine(event);
				this.stepInfo = getStepInfo(curTask);
				this.request = curTask?.request || lastReq || "";
			}
			return null;
		}

		// 이미 곁길 중: 시작점을 바꾸지 않고 도구 호출 수 증가
		this.count++;
		if (this.count === 6 || this.count === 12 || this.count === 20) {
			const step = this.stepInfo || getStepInfo(curTask);
			const req = this.request || curTask?.request || lastReq || "";
			return formatDetourReminder(this.count, step, req, this.errorLine);
		}
		return null;
	}
}
