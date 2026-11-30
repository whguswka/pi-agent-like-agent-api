// pi 번들의 스트리밍 도구 인자 재파싱을 줄이는 load 훅 등록 (compat/stream-args-hooks.mjs). bin/pi 가 늘 --import 로 실음
// module.register 가 없거나 실패하는 Node 에서는 조용히 건너뜀 (pi 는 원래대로 돎)
import { register } from "node:module";

try {
	if (typeof register === "function") register("./stream-args-hooks.mjs", import.meta.url);
} catch (e) {
	if (process.env.PI_DEBUG) console.error(`[pi-stream-args] 훅을 걸지 못함: ${e?.message || e}`);
}
