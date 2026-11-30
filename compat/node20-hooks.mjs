// pi 번들(runtime/dist/bundle)의 node:fs / node:module import 를 shim 으로 연결하는 resolve hook
import { createRequire } from "node:module";

const SHIMS = {
  "node:fs": new URL("./shims/fs.mjs", import.meta.url).href,
  fs: new URL("./shims/fs.mjs", import.meta.url).href,
  "node:module": new URL("./shims/module.mjs", import.meta.url).href,
  module: new URL("./shims/module.mjs", import.meta.url).href,
};
export async function resolve(specifier, context, next) {
  const shim = SHIMS[specifier];
  if (shim && context.parentURL && /\/runtime\/dist\/bundle\//.test(context.parentURL)) {
    return { url: shim, shortCircuit: true };
  }
  return next(specifier, context);
}

// zstd 가 없는 Node(22.15 미만)에서는 번들의 HTTP 라이브러리(undici 8.12+, pi 1.5 이후)가 HTTPS 요청에
//  'accept-encoding: br, gzip, deflate, zstd' 를 보내지 않게 함. 보내면 서버가 zstd 로 답할 수 있는데
//  node20.mjs 의 zstd 함수는 빈 껍데기(부르면 오류)라 그 요청이 실패함. 원문이 없으면(0.87 번들 등) 그대로.
//  이 훅은 따로 도는 스레드에서 불리므로 node20.mjs 가 채우기 전의 zlib 을 보고 판단함
const NO_ZSTD = typeof createRequire(import.meta.url)("node:zlib").createZstdDecompress !== "function";
const ADVERTISE = '"br, gzip, deflate, zstd"';
export async function load(url, context, next) {
  const result = await next(url, context);
  if (!NO_ZSTD || !/\/runtime\/dist\/bundle\//.test(url) || result.format !== "module" || result.source == null) return result;
  const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
  if (!source.includes(ADVERTISE)) return result;
  return { ...result, source: source.split(ADVERTISE).join('"br, gzip, deflate"') };
}
