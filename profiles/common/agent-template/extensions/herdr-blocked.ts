/**
 * herdr blocked 상태 전달
 *
 * pi 의 확인/선택/입력/에디터 창(ui_prompt_start)이 뜨는 동안 herdr 에게
 * "blocked" 상태를 알린다. 창이 닫히면(ui_prompt_end) blocked 를 끈다.
 * herdr 가 없을 때는 받는 쪽이 없을 뿐, 부작용이 없다.
 */

export default function (pi: any) {
	let active = false;
	let emittedShutdown = false;

	function emit(activeNow: boolean, label?: string) {
		try {
			pi.events.emit("herdr:blocked", { active: activeNow, label });
		} catch {
			// herdr 가 없거나 통신이 실패해도 pi 동작을 막지 않는다
		}
	}

	pi.on("ui_prompt_start", (event: any) => {
		if (active) {
			return;
		}
		active = true;
		emittedShutdown = false;
		const label = event?.title || event?.message || "확인 대기";
		emit(true, label);
	});

	pi.on("ui_prompt_end", () => {
		if (!active) {
			return;
		}
		active = false;
		emit(false);
	});

	// 세션이 끝날 때 blocked 가 남아 있으면 한 번 정리한다
	pi.on("session_shutdown", async () => {
		if (active && !emittedShutdown) {
			active = false;
			emittedShutdown = true;
			emit(false);
		}
	});
}
