/**
 * print/json 모드에서 모델 오류 시 종료 코드 1
 *
 * pi 원본은 text 모드에서만 마지막 assistant 메시지의 stopReason 이
 * error/aborted 인지 보고 exit code 1 을 돌려 준다. 키트 확장이 추가한
 * 메시지 때문에 마지막 메시지가 assistant 가 아니게 되어 json 모드나
 * 경우에 따라 text 모드에서도 rc 0 이 나오는 문제를 덮어 쓴다.
 *
 * agent_end 의 messages 끝 assistant 의 stopReason 을 매번 덮어 쓰고,
 * agent_settled 에서 최종 값을 확정한다. process.on("exit") 에서
 * print/json 모드이고 마지막 메시지가 assistant 이며 stopReason 이
 * error/aborted 일 때 exitCode 를 1 로 바꾼다.
 */

type State = {
	mode: string | undefined;
	lastStopReason: string | undefined;
	lastWasAssistant: boolean;
};

export function decideExitCode(
	state: State,
	currentExitCode?: number,
): number | undefined {
	if (state.mode !== "print" && state.mode !== "json") return currentExitCode;
	if (!state.lastWasAssistant) return currentExitCode;
	if (state.lastStopReason === "error" || state.lastStopReason === "aborted") {
		if (currentExitCode === undefined || currentExitCode === 0) return 1;
	}
	return currentExitCode;
}

const STATE: State = (globalThis as any).__piPrintExitState ||= {
	mode: undefined,
	lastStopReason: undefined,
	lastWasAssistant: false,
};

function resetState(mode?: string) {
	STATE.mode = mode;
	STATE.lastStopReason = undefined;
	STATE.lastWasAssistant = false;
}

export default function (pi: any) {
	pi.on("session_start", async (_event: unknown, ctx: any) => {
		resetState(ctx?.mode);
	});

	pi.on("agent_end", async (event: any, ctx: any) => {
		const mode = ctx?.mode;
		if (mode) STATE.mode = mode;
		if (STATE.mode !== "print" && STATE.mode !== "json") return;

		const msgs: any[] = event?.messages || [];
		// 키트 확장이 오류 뒤에 메시지를 더하면 마지막 메시지가 assistant 가 아닐 수 있다.
		// 마지막 assistant 메시지를 끝에서부터 찾아 그 stopReason 을 쓴다.
		let found = false;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (m?.role === "assistant") {
				STATE.lastWasAssistant = true;
				STATE.lastStopReason = m.stopReason;
				found = true;
				break;
			}
		}
		if (!found) {
			STATE.lastWasAssistant = false;
			STATE.lastStopReason = undefined;
		}
	});

	pi.on("agent_settled", async (_event: unknown, ctx: any) => {
		const mode = ctx?.mode;
		if (mode) STATE.mode = mode;
		// agent_end 에서 이미 마지막 assistant 의 stopReason 을 덮어 썼으므로
		// 여기서는 mode 가 print/json 인지 최종 확정만 한다.
		if (STATE.mode !== "print" && STATE.mode !== "json") return;
	});

	if (!(globalThis as any).__piPrintExitHooked) {
		(globalThis as any).__piPrintExitHooked = true;
		process.on("exit", () => {
			process.exitCode = decideExitCode(STATE, process.exitCode);
		});
	}
}
