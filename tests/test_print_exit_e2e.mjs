// print-exit.ts end-to-end 시험.
// 127.0.0.1 임의 포트에 늘 503 JSON 을 주는 가짜 OpenAI 호환 서버를 띄우고,
// 임시 폴더를 PI_CODING_AGENT_DIR 로 해 키트 agent-template 를 복사한 뒤
// models.json/settings.json 에 가짜 provider·모델을 넣고,
// print-exit.ts 를 제거한 "수정 전" 과 있는 "수정 후" 로 각각 돌려
// rc 와 stderr 끝 줄, 정상 응답 시 rc 를 표로 남긴다.
// 사용법: node tests/test_print_exit_e2e.mjs
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const REPO = join(ROOT, "..");
const tmp = mkdtempSync(join(tmpdir(), "pi-print-exit-"));
const portFile = join(tmp, "port.txt");
const agentDir = join(tmp, "agent");
const serverFile = join(tmp, "fake-server.mjs");

const NODE = process.execPath;

// 가짜 OpenAI 호환 서버
const serverSrc = `import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const mode = process.env.FAKE_MODE || "busy";
const portFile = process.env.PORT_FILE;
const model = "fake";
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      return;
    }
    if (mode === "busy") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "server_busy", type: "server_error" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    const chunk = (obj) => \`data: \${JSON.stringify(obj)}\\n\\n\`;
    res.write(chunk({ id: "x", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }));
    res.write(chunk({ id: "x", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] }));
    res.write(chunk({ id: "x", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.write("data: [DONE]\\n\\n");
    res.end();
  });
});
server.listen(0, "127.0.0.1", () => {
  writeFileSync(portFile, String(server.address().port));
});
`;
writeFileSync(serverFile, serverSrc);

function startServer(mode) {
  // 앞 서버가 적은 포트가 남아 있으면 새 서버가 적기 전에 그 (닫힌) 포트를 읽음: Windows 처럼 Node 가 50ms 안에 뜨지 않으면 'Connection error'
  rmSync(portFile, { force: true });
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [serverFile], {
      env: { ...process.env, FAKE_MODE: mode, PORT_FILE: portFile },
      stdio: "ignore",
    });
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      try {
        const port = Number(readFileSync(portFile, "utf8").trim());
        if (port > 0) {
          clearInterval(timer);
          resolve({ child, port });
        }
      } catch {
        if (Date.now() > deadline) {
          clearInterval(timer);
          child.kill("SIGTERM");
          reject(new Error("가짜 서버가 포트를 열지 못했습니다"));
        }
      }
    }, 50);
  });
}

function stopServer(server) {
  return new Promise((resolve) => {
    if (!server.child) return resolve();
    server.child.on("exit", () => resolve());
    server.child.kill("SIGTERM");
    const t = setTimeout(() => { try { server.child.kill("SIGKILL"); } catch {} }, 2000);
    server.child.on("exit", () => clearTimeout(t));
  });
}

function setupAgent(port, withPrintExit) {
  // agent-template 복사
  cpSync(join(REPO, "profiles", "common", "agent-template"), agentDir, { recursive: true, force: true });
  cpSync(join(REPO, "profiles", "jupyter", "agent-template"), agentDir, { recursive: true, force: true });
  // bridge.json: 테스트 중 불필요한 경고/점검 끄기
  writeFileSync(
    join(agentDir, "bridge.json"),
    JSON.stringify(
      {
        guard: false,
        doc_rules: false,
        done_checks: false,
        todo_enforce: false,
        syntax_check: false,
        team_rules: false,
        notify_after_seconds: 0,
        remember_offer: false,
      },
      null,
      2,
    ) + "\n",
  );
  // models.json: 가짜 provider
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          fake: {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: "openai-completions",
            apiKey: "EMPTY",
            compat: { supportsDeveloperRole: false },
            models: [{ id: "fake", name: "Fake 503/200", contextWindow: 32768, maxTokens: 4096 }],
          },
        },
      },
      null,
      2,
    ) + "\n",
  );
  // settings.json: 가짜 모델, retry 끄기, 짧은 타임아웃
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(
      {
        defaultProvider: "fake",
        defaultModel: "fake",
        enableInstallTelemetry: false,
        retry: {
          enabled: false,
          maxRetries: 0,
          baseDelayMs: 0,
          maxAgentDelayMs: 0,
          provider: { timeoutMs: 3000, maxRetries: 0, maxRetryDelayMs: 0 },
        },
      },
      null,
      2,
    ) + "\n",
  );
  if (!withPrintExit) {
    try {
      const p = join(agentDir, "extensions", "print-exit.ts");
      rmSync(p);
    } catch {}
  }
}

function runPi(args, label) {
  const binPi = join(REPO, "bin", "pi");
  const env = {
    ...process.env,
    PI_NODE: NODE,
    PI_CODING_AGENT_DIR: agentDir,
  };
  const result = spawnSync("bash", ["-c", `"${binPi}" ${args}`], {
    env,
    cwd: REPO,
    input: "",
    timeout: 30000,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  const rc = result.status ?? (result.signal ? 128 : 1);
  const stdout = result.stdout || "";
  const stderr = (result.stderr || "").trim();
  const lastStderr = stderr.split(/\r?\n/).filter(Boolean).pop() || "";
  return { rc, stdout, stderr, lastStderr };
}

function lastAgentEndMessages(stdout) {
  let last = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "agent_end" && Array.isArray(ev?.messages)) {
        last = ev.messages;
      }
    } catch {}
  }
  return last;
}

let fails = 0;
const check = (name, cond, detail = "") => {
  console.log((cond ? "OK   " : "FAIL ") + name + (cond ? "" : ` -> ${JSON.stringify(detail)}`.slice(0, 700)));
  if (!cond) fails++;
};

let server;
let beforeRows = [];
let afterRows = [];
try {
  server = await startServer("busy");
  const port = server.port;

  // 수정 전: print-exit.ts 제거
  setupAgent(port, false);
  const beforeText = runPi('--model fake -p "hi"', "before-text-busy");
  const beforeJson = runPi('--model fake --mode json -p "hi"', "before-json-busy");
  beforeRows = [
    { case: "text 503", rc: beforeText.rc, lastStderr: beforeText.lastStderr },
    { case: "json 503", rc: beforeJson.rc, lastStderr: beforeJson.lastStderr },
  ];
  const beforeMessages = lastAgentEndMessages(beforeJson.stdout);
  console.log("\n[수정 전]");
  beforeRows.forEach((r) => console.log(`- ${r.case}: rc=${r.rc}, stderr 끝 줄=${JSON.stringify(r.lastStderr)}`));
  console.log("수정 전 --mode json 마지막 agent_end messages (역순):");
  (beforeMessages?.slice().reverse() || []).slice(0, 3).forEach((m) => {
    console.log(`  role=${m.role}, stopReason=${m.stopReason}, errorMessage=${JSON.stringify(m.errorMessage || "")}`);
  });

  // 수정 후: print-exit.ts 복원
  setupAgent(port, true);
  const afterTextBusy = runPi('--model fake -p "hi"', "after-text-busy");
  const afterJsonBusy = runPi('--model fake --mode json -p "hi"', "after-json-busy");

  // 정상 200 응답
  await stopServer(server);
  server = await startServer("ok");
  setupAgent(server.port, true);
  const afterTextOk = runPi('--model fake -p "hi"', "after-text-ok");
  const afterJsonOk = runPi('--model fake --mode json -p "hi"', "after-json-ok");

  afterRows = [
    { case: "text 503", rc: afterTextBusy.rc, lastStderr: afterTextBusy.lastStderr },
    { case: "json 503", rc: afterJsonBusy.rc, lastStderr: afterJsonBusy.lastStderr },
    { case: "text 200", rc: afterTextOk.rc, lastStderr: afterTextOk.lastStderr },
    { case: "json 200", rc: afterJsonOk.rc, lastStderr: afterJsonOk.lastStderr },
  ];
  console.log("\n[수정 후]");
  afterRows.forEach((r) => console.log(`- ${r.case}: rc=${r.rc}, stderr 끝 줄=${JSON.stringify(r.lastStderr)}`));

  // 기대: 수정 후 503 은 rc 1, 200 은 rc 0
  check("수정 후 text 503 rc=1", afterTextBusy.rc === 1, afterTextBusy);
  check("수정 후 json 503 rc=1", afterJsonBusy.rc === 1, afterJsonBusy);
  check("수정 후 text 200 rc=0", afterTextOk.rc === 0, afterTextOk);
  check("수정 후 json 200 rc=0", afterJsonOk.rc === 0, afterJsonOk);
} catch (e) {
  console.error("E2E 시험 실패:", e.message);
  fails++;
} finally {
  await stopServer(server);
  rmSync(tmp, { recursive: true, force: true });
}

process.exit(fails ? 1 : 0);
