// 모듈 load 훅: pi 번들의 openai-completions 청크가 스트리밍 도구 인자를 조각마다 처음부터 다시 파싱하지 않게 함
//  (pi 0.87.1: 조각마다 block.arguments = parseStreamingJson(지금까지 받은 전체) -> 인자 크기의 제곱으로 느려지고
//   그동안 이벤트 루프가 멈춤. 156 실측 write 20KB 1.1초, 50KB 6.7초. DeepSeek Harness(MIT)도 pi-ai 를 고쳐 같은 것을 없앰)
// - 조각 중간의 파싱은 도구 호출마다 200ms 에 한 번만 (첫 조각은 바로). 그 사이에는 앞서 파싱한 값이 화면 미리보기에 남음
// - 도구 호출이 끝날 때의 최종 파싱(같은 파일의 toolcall_end 직전)은 건드리지 않음 -> 최종 인자는 그대로
// - 마지막 파싱 시각은 메시지 객체가 아니라 이 청크 안의 WeakMap 에 둠 (객체에 붙이면 세션 기록·다시 보내기에 섞임)
// - runtime/ 파일은 고치지 않음. 바꿀 원문이 정확히 없으면(pi 버전이 바뀜) 원본 그대로
const TARGET_RE = /\/runtime\/dist\/bundle\/chunks\/openai-completions-[^/]+\.js$/;
export const BEFORE = 'block.partialArgs=(block.partialArgs??"")+toolCall.function.arguments,block.arguments=parseStreamingJson(block.partialArgs)';
const AT = "__piStreamArgsAt";
export const AFTER = `block.partialArgs=(block.partialArgs??"")+toolCall.function.arguments,(Date.now()-(${AT}.get(block)??-Infinity)>=200&&(block.arguments=parseStreamingJson(block.partialArgs),${AT}.set(block,Date.now())))`;

/** 청크 원문을 바꿈. 바꿀 곳이 정확히 1곳이 아니면 null */
export function transform(source) {
	if (source.split(BEFORE).length !== 2 || source.includes(AT)) return null;
	// 선언은 끝에 붙임 (줄 번호가 바뀌지 않음. 이 코드는 모듈을 다 읽은 뒤 스트리밍 중에만 돌므로 const 가 이미 준비됨)
	return `${source.replace(BEFORE, AFTER)}\n;const ${AT}=new WeakMap();\n`;
}

export async function load(url, context, nextLoad) {
	const result = await nextLoad(url, context);
	if (!TARGET_RE.test(url) || result.format !== "module" || result.source == null) return result;
	const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
	const out = transform(source);
	if (process.env.PI_DEBUG) console.error(`[pi-stream-args] ${out ? "적용" : "바꿀 원문이 없어 그대로"}: ${url}`);
	return out ? { ...result, source: out } : result;
}
