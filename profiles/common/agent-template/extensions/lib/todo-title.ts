/**
 * todo 제목·메모 규칙 정제 (P1-2) — 0ms 규칙 기반 + 선택적 경량 보조 모델
 *
 * 1단계 (항상, 0ms): 요청 라벨(A:, B1:, 1:)과 장문 메모를 규칙으로 뽑아낸다. 화면에 보일 때만 쓰고 저장하는 글은 바꾸지 않는다.
 *   - 숫자 라벨 제거: "1: fit() 색상 절단" → "fit() 색상 절단"
 *   - 알파벳 라벨 제거(기술 약어 보호): "A: ctx 변경" → "ctx 변경"이 되지만 "S3: 버킷 삭제"는 그대로
 *   - 진행 메모 분리: 제목이 28자 넘고 " — "나 끝 (...) 가 있으면 앞은 title, 뒤는 note (글자 수로 자르지 않음)
 *   - 작업 제목: "너는 …가 아니라" 머리말 줄을 건너뛰고 첫 # 헤딩 또는 실질 첫 줄
 * 2단계 (옵트인, todo_title_model): id 가 있는 구조화 항목만 비동기로 다듬는다.
 *   모델 id 는 "my-server/small/model-1" 처럼 첫 / 기준으로 provider/id 를 나누고,
 *   반드시 modelRegistry.getApiKeyAndHeaders(model) 로 !sed 명령형 키까지 해석된 인증을 쓴다.
 *   (lib/relay.ts 의 smallModel() 은 방어 프로파일 boolean 이므로 이곳과 무관하다.)
 *
 * 설정 (bridge.json): "todo_title_sanitize": true (기본 켬), "todo_title_model": "" (기본 꺼짐)
 */

/** 기술 약어 화이트리스트 — 라벨로 보이지만 지우면 안 되는 것 */
export const TECH_ABBREV = /^(?:S3|V\d+|L\d+|H\d+|P[0-3]|M\d+|K8S|EC2|R\d+|T\d+)$/i;
/** 앞쪽 라벨: "1: ", "2.1) ", "A: ", "B1: ", "A+B: " */
const NUM_LABEL = /^\d{1,2}(?:\.\d{1,2})?\s*[:.)]\s+/;
const ALPHA_LABEL = /^([A-Z]\d*(?:\+[A-Z]\d*)*)\s*[:.)]\s+(.+)$/;

/** 라벨이 기술 약어이거나 요청문이 그 라벨을 쓰는지 (그래야만 지운다) */
function labelWorthRemoving(lbl: string, requestText: string): boolean {
	if (TECH_ABBREV.test(lbl)) return false;
	if (lbl.length === 1 || lbl.includes("+") || /^[A-G][1-9]$/.test(lbl)) return true;
	// 요청문(작업 지시)에 같은 라벨이 실제 항목 표로 쓰였을 때만 (예: "B1.")
	return !!requestText && new RegExp(`(^|[^\\w])${lbl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[:.)]`, "m").test(requestText);
}

/** 항목 하나: 라벨 제거(기술 약어·요청문에 없는 라벨은 보존) + 제목이 길면 메모 분리. {text, note} 로 준다 */
export function sanitizeTodoItem(text: string, requestText = ""): { text: string; note?: string } {
	let t = String(text ?? "").trim();
	const m = t.match(ALPHA_LABEL);
	if (m && labelWorthRemoving(m[1], requestText)) t = m[2].trim();
	if (NUM_LABEL.test(t)) t = t.replace(NUM_LABEL, "");
	let note: string | undefined;
	if (t.length > 28) {
		const dash = t.indexOf(" — ");
		if (dash > 0) {
			note = t.slice(dash + 3).trim();
			t = t.slice(0, dash).trim();
		} else {
			const par = t.match(/^(.{4,32}?)\s*([（(].*[）)])\s*$/);
			if (par) {
				t = par[1].trim();
				note = par[2].trim();
			}
		}
	}
	return { text: t, ...(note ? { note } : {}) };
}

/** 작업 제목: 머리말("너는 …가 아니라" 로 시작하는 지시문) 줄을 건너뛰고 첫 # 헤딩 또는 실질 첫 줄을 고른다 */
export function cleanRequestTitle(text: string): string {
	const lines = String(text ?? "").replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
	const head = lines.find((l) => /^#(?!#)/.test(l));
	const first = head ?? lines.find((l) => !/^너는 .{1,20}[이가] 아니라/.test(l)) ?? lines[0] ?? "";
	return head ? first.replace(/^#+\s*/, "") : first;
}

/** 모델 id "my-server/small/model-1" → provider "my-server", id "small/model-1" (첫 / 기준) */
export function splitModelId(v: string): { provider: string; id: string } | null {
	const sep = String(v || "").indexOf("/");
	if (sep <= 0) return null;
	return { provider: v.slice(0, sep), id: v.slice(sep + 1) };
}

export type TitleRefineItem = { id: string; text: string };

/**
 * 선택적 경량 모델 제목 다듬기 — todo_title_model 이 켜져 있을 때만 부른다 (호출측에서 id 있는 항목만 넘긴다).
 * getApiKeyAndHeaders(model) 결과 { ok, apiKey, headers, baseUrl, error } 를 그대로 쓰고, !ok 이면 null (1단계 결과 유지).
 * 응답 { taskTitle?, titles: { id: 제목 } } 은 여기서 검증한 모양만 돌려준다.
 */
export async function refineTitles(
	modelSetting: string,
	items: TitleRefineItem[],
	request: string,
	registry: any,
	timeoutMs = 2500,
): Promise<{ taskTitle?: string; titles: Record<string, string> } | null> {
	if (!modelSetting || !items?.length) return null;
	const { provider, id } = splitModelId(modelSetting) || {};
	if (!provider || !id) return null;
	const model = registry?.find?.(provider, id);
	if (!model) return null;
	const auth = await registry.getApiKeyAndHeaders?.(model);
	if (!auth?.ok) return null;
	const baseUrl = auth.baseUrl ?? model.baseUrl;
	if (!baseUrl) return null;
	const body = {
		messages: [
			{ role: "system", content: "할 일 목록 단계 제목을 20자 안팎 동사형으로 다듬는다. JSON {titles:{id:제목}, taskTitle?} 만 출력." },
			{ role: "user", content: JSON.stringify({ request, items: items.map((it) => ({ id: it.id, title: it.text })) }) },
		],
		temperature: 0,
		max_tokens: 256,
	};
	let res: Response;
	try {
		res = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...(auth.headers || {}), ...(auth.apiKey ? { Authorization: `Bearer ${auth.apiKey}` } : {}) },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch {
		return null;
	}
	if (!res.ok) return null;
	let data: any;
	try {
		data = await res.json();
	} catch {
		return null;
	}
	let out: any;
	try {
		out = JSON.parse(String(data?.choices?.[0]?.message?.content || "").replace(/^```(?:json)?\s*|\s*```$/g, ""));
	} catch {
		return null;
	}
	if (!out || typeof out !== "object") return null;
	const known = new Set(items.map((it) => it.id));
	const titles: Record<string, string> = {};
	for (const [k, v] of Object.entries(out.titles || {})) if (known.has(k) && typeof v === "string" && v.trim()) titles[k] = String(v).trim().slice(0, 60);
	const taskTitle = typeof out.taskTitle === "string" && out.taskTitle.trim() ? out.taskTitle.trim().slice(0, 30) : undefined;
	return Object.keys(titles).length || taskTitle ? { ...(taskTitle ? { taskTitle } : {}), ...(Object.keys(titles).length ? { titles } : {}) } : null;
}
