// bin/pi 의 파이프/stdin 처리 시험. 실제 node 대신 가짜 node(PI_NODE)를 써 stdin 만 기록한다.
// 사용법: node tests/test_stdin_pipe.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "pi-stdin-"));
const fakeNodePy = join(tmp, "fake-node.py");
const fakeNode = join(tmp, "node"); // 이름이 node 여야 find-node.sh 의 이름 검사를 통과
const binPi = join(ROOT, "..", "bin", "pi");

const fakeNodeSrc = `#!/usr/bin/env python3
import os, sys, time, select
args = sys.argv[1:]
if args in (["-v"], ["--version"]):
    print("v24.0.0")
    sys.exit(0)
if len(args) >= 2 and args[0] == "-e":
    sys.exit(0)
out = os.environ.get("PI_FAKE_NODE_STDOUT")
if os.environ.get("PI_FAKE_NODE_RECORD_LINK"):
    try:
        data = os.readlink("/proc/self/fd/0")
    except OSError:
        data = ""
else:
    deadline = time.time() + 0.3
    data = ""
    while time.time() < deadline:
        try:
            ready, _, _ = select.select([sys.stdin], [], [], 0.05)
            if ready:
                chunk = sys.stdin.read()
                data += chunk
                if chunk == "": break
        except (OSError, ValueError):
            break
if out:
    with open(out, "w") as f:
        f.write(data)
sys.exit(0)
`;
writeFileSync(fakeNodePy, fakeNodeSrc);
writeFileSync(
	fakeNode,
	`#!/usr/bin/env bash\n` +
		`if [ "$1" = "--input-type=module" ]; then\n` +
		`  exec node "$@"\n` +
		`fi\n` +
		`exec "${fakeNodePy}" "$@"\n`,
);
chmodSync(fakeNodePy, 0o755);
chmodSync(fakeNode, 0o755);

let fails = 0;
const check = (name, cond, detail = "") => {
	console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : ` -> ${JSON.stringify(detail)}`.slice(0, 700)));
	if (!cond) fails++;
};

function runCase(name, bashCmd, expectContent, minMs = 0, maxMs = 4000, expectStderrContains = "") {
	const outFile = join(tmp, `${name}.stdin`);
	const env = {
		...process.env,
		PI_NODE: fakeNode,
		PI_CODING_AGENT_DIR: tmp,
		PI_FAKE_NODE_STDOUT: outFile,
		PI_STDIN_WAIT: "2",
	};
	const start = Date.now();
	const result = spawnSync("bash", ["-c", bashCmd], { env, cwd: ROOT, timeout: maxMs + 1000, stdio: "pipe" });
	const elapsed = Date.now() - start;
	const got = (() => {
		try {
			return readFileSync(outFile, "utf8");
		} catch {
			return "(no file)";
		}
	})();
	check(`${name}: 내용 ${expectContent === "" ? "비어 있음" : `"${expectContent}"`}`, got === expectContent, { got, expectContent, stdout: result.stdout?.toString(), stderr: result.stderr?.toString(), elapsed });
	check(`${name}: 시간 ${minMs}~${maxMs}ms`, elapsed >= minMs && elapsed <= maxMs, { elapsed });
	if (expectStderrContains) {
		const stderr = result.stderr?.toString() || "";
		check(`${name}: stderr 에 "${expectStderrContains}" 포함`, stderr.includes(expectStderrContains), { stderr });
	}
}

// ① 열린 빈 FIFO: 2초 남짓에 끝나고 stdin 은 빈 것
const fifo = join(tmp, "empty.fifo");
spawnSync("mkfifo", [fifo]);
runCase(
	"empty_fifo",
	`(exec 3<>"${fifo}"; timeout 4 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "empty_fifo.stdin")}" "${binPi}" -p "say hi" <"${fifo}"; echo rc=\$?)`,
	"",
	1500,
	3500,
);

// ② echo hello: "hello" 그대로
runCase(
	"echo_hello",
	`printf 'hello' | env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "echo_hello.stdin")}" "${binPi}" -p "say hi"`,
	"hello",
	0,
	800,
);

// ③ 1초 뒤에 쓰는 파이프: "late" 그대로
runCase(
	"late_pipe",
	`(sleep 1; printf 'late') | env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "late_pipe.stdin")}" "${binPi}" -p "say hi"`,
	"late",
	500,
	2500,
);

// ④ /dev/null: 즉시, 빈 stdin
runCase(
	"dev_null",
	`env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "dev_null.stdin")}" "${binPi}" -p "say hi" </dev/null`,
	"",
	0,
	500,
);

// ⑤ --mode rpc + 열린 FIFO: 손대지 않음(가짜 node 가 0.3초 안에 끝남)
const fifoRpc = join(tmp, "rpc.fifo");
spawnSync("mkfifo", [fifoRpc]);
runCase(
	"rpc_fifo",
	`(exec 3<>"${fifoRpc}"; timeout 2 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "rpc_fifo.stdin")}" "${binPi}" -p "say hi" --mode rpc <"${fifoRpc}"; echo rc=\$?)`,
	"",
	0,
	800,
);

// ⑥ PI_STDIN_WAIT=0: 열린 빈 FIFO 도 즉시 판정
const fifoZero = join(tmp, "zero.fifo");
spawnSync("mkfifo", [fifoZero]);
runCase(
	"stdin_wait_zero",
	`(exec 3<>"${fifoZero}"; env PI_STDIN_WAIT=0 timeout 2 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "stdin_wait_zero.stdin")}" "${binPi}" -p "say hi" <"${fifoZero}"; echo rc=\$?)`,
	"",
	0,
	800,
);

// ⑦ --mode json + 열린 FIFO (-p 없음): 대기 판정이 적용되어 2초 남짓에 끝나고 stdin 은 빈 것
const fifoJson = join(tmp, "json.fifo");
spawnSync("mkfifo", [fifoJson]);
runCase(
	"json_fifo",
	`(exec 3<>"${fifoJson}"; timeout 4 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "json_fifo.stdin")}" "${binPi}" --mode json --model fake <"${fifoJson}"; echo rc=\$?)`,
	"",
	1500,
	3500,
);

// ⑧ --system-prompt --help -p hi: --help 가 옵션 값처럼 보여도 래퍼는 의심스러우면 대기 검사를 한다.
const fifoHelpOpt = join(tmp, "help-opt.fifo");
spawnSync("mkfifo", [fifoHelpOpt]);
runCase(
	"help_as_option_value",
	`(exec 3<>"${fifoHelpOpt}"; timeout 4 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "help_as_option_value.stdin")}" PI_STDIN_WAIT="2" "${binPi}" --system-prompt --help -p hi <"${fifoHelpOpt}"; echo rc=\\$?)`,
	"",
	1500,
	3500,
	"무시합니다",
);

// ⑨ --mode=rpc -p hi: pi 0.87.1 은 --mode=rpc 를 인식하지 않으므로 래퍼도 모드가 아닌 인자로 본다.
const fifoModeEq = join(tmp, "mode-eq.fifo");
spawnSync("mkfifo", [fifoModeEq]);
runCase(
	"mode_eq_rpc",
	`(exec 3<>"${fifoModeEq}"; timeout 4 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "mode_eq_rpc.stdin")}" PI_STDIN_WAIT="2" "${binPi}" --mode=rpc -p hi <"${fifoModeEq}"; echo rc=\\$?)`,
	"",
	1500,
	3500,
	"무시합니다",
);

// ⑩ --system-prompt --mode rpc -p hi: --mode 는 --system-prompt 의 값으로 소비되므로 rpc 모드가 아님. -p 가 있고 stdin 이 FIFO 라서 대기 검사 후 안내.
const fifoSysModeRpc = join(tmp, "sys-mode-rpc.fifo");
spawnSync("mkfifo", [fifoSysModeRpc]);
runCase(
	"system_prompt_mode_rpc_p_hi",
	`(exec 3<>"${fifoSysModeRpc}"; timeout 4 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "system_prompt_mode_rpc_p_hi.stdin")}" PI_STDIN_WAIT="2" "${binPi}" --system-prompt --mode rpc -p hi <"${fifoSysModeRpc}"; echo rc=\\$?)`,
	"",
	1500,
	3500,
	"무시합니다",
);

// ⑪ --model x --mode rpc: 래퍼가 rpc 로 판정해 stdin 을 건드리지 않음(기존 rpc 시험과 같은 기대값).
const fifoModelModeRpc = join(tmp, "model-mode-rpc.fifo");
spawnSync("mkfifo", [fifoModelModeRpc]);
runCase(
	"model_x_mode_rpc",
	`(exec 3<>"${fifoModelModeRpc}"; timeout 2 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "model_x_mode_rpc.stdin")}" "${binPi}" --model x --mode rpc <"${fifoModelModeRpc}"; echo rc=\\$?)`,
	"",
	0,
	800,
);

// ⑫ --system-prompt -p hi: -p 가 --system-prompt 의 값으로 소비되므로 print 플래그가 없음. stdin 이 FIFO 라서 대기 검사 후 안내.
const fifoSysPromptPHi = join(tmp, "sys-prompt-p-hi.fifo");
spawnSync("mkfifo", [fifoSysPromptPHi]);
runCase(
	"system_prompt_p_hi",
	`(exec 3<>"${fifoSysPromptPHi}"; timeout 4 env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "system_prompt_p_hi.stdin")}" PI_STDIN_WAIT="2" "${binPi}" --system-prompt -p hi <"${fifoSysPromptPHi}"; echo rc=\\$?)`,
	"",
	1500,
	3500,
	"무시합니다",
);

// ⑬ parseArgs 를 못 찾는 경우: runtime chunks 가 없는 복사본을 쓰면 stdin 처리 없이 원래대로 넘어간다(내용 파이프로 대기 없이 끝남).
const fakePiHome = join(tmp, "fake-pi-home");
const fakeBin = join(fakePiHome, "bin", "pi");
mkdirSync(join(fakePiHome, "bin"), { recursive: true });
mkdirSync(join(fakePiHome, "runtime", "dist", "bundle", "chunks"), { recursive: true });
cpSync(binPi, fakeBin);
cpSync(join(ROOT, "..", "bin", "find-node.sh"), join(fakePiHome, "bin", "find-node.sh"));
cpSync(join(ROOT, "..", "bin", "kit-config.sh"), join(fakePiHome, "bin", "kit-config.sh"));
runCase(
	"parse_chunk_missing_pipe",
	`printf 'data' | env PI_NODE="${fakeNode}" PI_FAKE_NODE_STDOUT="${join(tmp, "parse_chunk_missing_pipe.stdin")}" PI_STDIN_WAIT="2" "${fakeBin}" --mode json --model fake`,
	"data",
	0,
	800,
);

// ⑭ 터미널 + --system-prompt -p hi → stdin 이 /dev/null 이 아님
// ⑮ 터미널 + -p hi → /dev/null
const hasScript = (() => {
	try {
		const r = spawnSync("which", ["script"], { encoding: "utf8" });
		return r.status === 0 && r.stdout.trim().length > 0;
	} catch {
		return false;
	}
})();

if (hasScript) {
	function runTerminal(name, args, expectIsDevNull) {
		const outFile = join(tmp, `${name}.link`);
		const env = {
			...process.env,
			PI_NODE: fakeNode,
			PI_CODING_AGENT_DIR: tmp,
			PI_FAKE_NODE_STDOUT: outFile,
			PI_FAKE_NODE_RECORD_LINK: "1",
		};
		const result = spawnSync("script", ["-qec", `${binPi} ${args}`, "/dev/null"], { env, cwd: ROOT, timeout: 8000, stdio: "pipe" });
		const got = (() => {
			try {
				return readFileSync(outFile, "utf8");
			} catch {
				return "(no file)";
			}
		})();
		const isDevNull = got === "/dev/null";
		check(`${name}: stdin /dev/null = ${expectIsDevNull}`, isDevNull === expectIsDevNull, { got, stdout: result.stdout?.toString(), stderr: result.stderr?.toString() });
	}
	runTerminal("terminal_system_prompt_p_hi", "--system-prompt -p hi", false);
	runTerminal("terminal_p_hi", "-p hi", true);
	// ⑯ 터미널 + `--system-prompt -- -p hi` → stdin /dev/null
	runTerminal("terminal_system_prompt_dash_dash_p_hi", "--system-prompt -- -p hi", true);
	// ⑰ 터미널 + `-- -p hi` → stdin 유지(/dev/null 아님)
	runTerminal("terminal_dash_dash_p_hi", "-- -p hi", false);
} else {
	console.log("SKIP terminal tests: script command not found");
}

rmSync(tmp, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
