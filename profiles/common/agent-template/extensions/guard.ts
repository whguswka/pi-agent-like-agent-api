/**
 * 위험할 수 있는 명령 확인
 *
 * pi 는 LLM 이 정한 명령을 묻지 않고 실행한다. 되돌리기 어려운 작업만 실행 전에 사용자에게 묻는다.
 *  - bash: 폴더 지우기(rm -r 등), git push·reset --hard·clean·branch -D, 권한 일괄 변경, 디스크·시스템 명령,
 *          쿠버네티스 리소스 삭제(kubectl delete), 받은 스크립트 바로 실행(curl | sh), 패키지 제거, sudo, 데이터베이스 삭제,
 *          원격 저장소 바꾸기(glab·gh 의 mr merge 등, GitLab API 로 보내는 POST·PUT·DELETE),
 *          실행하는 셸 스크립트(bash x.sh, ./x.sh) 안의 git push·kubectl delete·glab 같은 원격 작업,
 *          S3·객체 저장소 지우기(aws s3 rm, mc rm, rclone delete 등, 파이썬 코드의 delete_objects), 데이터 행 지우기(DELETE FROM)
 *  - write/edit: 작업 폴더 밖의 파일 (임시 폴더는 제외). jupyter 모드에서는 노트북의 작업 폴더 기준
 *  - 읽기 전용 폴더(guard_readonly, 운영 소스 등): 그 안의 파일 쓰기·고치기, 그 안으로 복사·이동·리다이렉트,
 *    그 폴더의 git 저장소 바꾸기, 그 폴더 안에서 보기만 하는 명령이 아닌 것(스크립트 실행 등)
 *  - 보호 경로 (2026-11-05, Claude Code 의 보호 경로를 보고): git 저장소 안(.git/), 셸 시작 파일(~/.bashrc 등), PowerShell 프로필,
 *    ~/.ssh, ~/.gitconfig, pi 설정(~/.pi/agent) 에 쓰기·고치기·지우기. 작업 폴더 안이어도, guard_outside_writes 를 꺼도 묻는다 (git 명령 자체는 그대로)
 *  - 사용자가 직접 치는 !명령은 묻지 않는다 (이 확인은 LLM 이 요청한 도구 실행에만 걸림)
 *  - 거부하면 실행하지 않고 작업을 멈춘다. 물을 수 없는 실행 방식(pi -p)이면 막고 LLM 에게 이유를 알린다
 *  - 계획·확인 모드(modes.ts 의 /plan, /mode)에서는 직접 묻지 않고 이유만 넘긴다: 계획 모드는 막고, 확인 모드는 한 번에 묻는다
 *
 * 설정 (내 설정 파일 ~/.pi/agent/bridge.json, 고치면 바로 적용):
 *   "guard": false                          이 확인을 끔
 *   "guard_patterns": ["정규식", ...]        더 물어볼 명령
 *   "guard_allow": ["정규식", ...]           묻지 않을 명령 (&&·;·| 로 이은 명령은 하나씩 맞춰 봄. 예: "^git push origin feature/")
 *   "guard_outside_writes": false           작업 폴더 밖 파일 쓰기는 묻지 않음
 *   "guard_readonly": ["~/work/app-prod"]   읽기 전용 폴더 (~ 는 명령을 실행하는 곳의 홈: jupyter 모드면 노트북 홈)
 *   "guard_protected": false                보호 경로는 묻지 않음
 *   "guard_write_allow": ["~/work/reports"] 이 폴더 안의 파일 쓰기는 묻지 않음 (환경변수 PI_WRITE_ALLOW 와 합쳐짐. P0-2, 2026-12-05)
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, posix, resolve, win32 } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cleanPath, isPcAbsolute, windowsDrivePath } from "./lib/paths.ts";
import { nbRun, shq } from "./lib/relay.ts";
import { base, INTERP, parseShell, SHELLS, strip } from "./lib/shell.ts";

type Rule = { label: string; re: RegExp };

const RULES: Rule[] = [
	{ label: "폴더·파일 지우기 (rm -r)", re: /\brm\s+(?:-\S+\s+)*(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)/ },
	{ label: "폴더·파일 지우기 (find -delete)", re: /\bfind\b[^;&|\n]*\s-delete\b/ },
	{ label: "폴더·파일 지우기 (Windows)", re: /\b(?:rmdir|rd)\s+\/s\b|\bdel\s+(?:\/\w\s+)*\/s\b|\bRemove-Item\b[^;\n]*-Recurse/i },
	{ label: "폴더 지우기 (rmtree)", re: /\brmtree\s*\(/ },
	{ label: "원격 저장소에 올리기 (git push)", re: /\bgit\s+(?:-[Cc]\s+\S+\s+)*push\b/ },
	{ label: "git 변경 내용 버리기", re: /\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:reset\s+(?:\S+\s+)*--hard|clean\s+(?:\S+\s+)*-[a-zA-Z]*f|checkout\s+(?:-f\s+|--\s+)?\.(?:\s|$)|restore\s+(?:--\S+\s+)*\.(?:\s|$)|stash\s+(?:drop|clear))/ },
	{ label: "git 브랜치 지우기", re: /\bgit\s+(?:-[Cc]\s+\S+\s+)*branch\s+(?:\S+\s+)*-D\b/ },
	{ label: "권한·소유자 일괄 변경", re: /\b(?:chmod|chown)\s+(?:\S+\s+)*(?:-[a-zA-Z]*R|--recursive)\b/ },
	{ label: "디스크·시스템 명령", re: /\bmkfs(?:\.\w+)?\b|\bdd\s+[^;\n]*\bof=\/dev\/|(?:^|[;&|(]|\s)(?:shutdown|reboot|poweroff|halt)(?:\s|$)|\bformat\s+[a-zA-Z]:|\bdiskpart\b|\b(?:Stop|Restart)-Computer\b|\b(?:Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition)\b/i },
	{ label: "쿠버네티스 리소스 삭제", re: /\bkubectl\s+(?:\S+\s+)*delete\b|\bhelm\s+(?:uninstall|delete)\b/ },
	{ label: "받은 스크립트 바로 실행", re: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/ },
	{ label: "패키지 제거", re: /\bpip3?\s+uninstall\b|\bpython3?\s+-m\s+pip\s+uninstall\b|\bconda\s+(?:remove|uninstall|env\s+remove)\b|\bnpm\s+(?:uninstall|rm)\s+-g\b/ },
	{ label: "관리자 권한 (sudo)", re: /(?:^|[;&|(\s])sudo\s/ },
	{ label: "데이터베이스 삭제", re: /\bdrop\s+(?:table|database|schema)\b|\btruncate\s+table\b/i },
	// 글자 패턴 (인라인 코드·PowerShell·분석 실패 때). 명령 자리의 glab·gh·curl 은 checkSimple 이 낱말로 더 정확히 봄
	{
		label: "원격 저장소 바꾸기 (glab·gh, GitLab API)",
		re: /\b(?:glab|gh)\s+(?:mr|pr|issue|release|repo|label|variable|secret|workflow|run|ci)\s+(?!(?:list|ls|view|show|diff|status|checkout|co|clone|browse|search|trace|lint|help|checks|watch|get|download)\b)[a-z]|\b(?:glab|gh)\s+api\b[^;\n]*(?:-X\s*|--method[\s=])(?:POST|PUT|PATCH|DELETE)\b|\b(?:curl|wget)\b(?=[^;\n]*\/api\/v4\/)(?=[^;\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)\b|--request[\s=](?:POST|PUT|PATCH|DELETE)\b|--method[\s=](?:POST|PUT|PATCH|DELETE)\b|\s(?:-d|--data(?:-raw|-binary|-urlencode)?|-F|--form|--json|--post-data|--post-file)[\s=]))/i,
	},
	// 모델 운영의 remove_data 처럼 지우는 일이 정상인 경우도 있어 막지 않고 묻는다 (2026-10 모델 운영 시험 환경)
	{
		label: "S3·객체 저장소 지우기",
		re: /\baws\b[^;&|\n]*\bs3\s+(?:rm|rb|mv)\b|\baws\b[^;&|\n]*\bs3\s+sync\b[^;&|\n]*--delete\b|\baws\b[^;&|\n]*\bs3api\s+delete-(?:object|objects|bucket)\b|\bmc\s+(?:rm|rb|mv)\b|\bmc\s+mirror\b[^;&|\n]*--remove\b|\bs3cmd\b[^;&|\n]*\b(?:del|rm|rb|delete|mv)\b|\brclone\s+(?:delete|deletefile|purge|rmdir|rmdirs|sync|move|moveto)\b|\bgsutil\s+(?:-m\s+)?(?:rm|mv)\b|\bgsutil\s+(?:-m\s+)?rsync\b[^;&|\n]*\s-[a-zA-Z]*d|\bhdfs\s+dfs\s+-rm/,
	},
	// 파이썬 코드(python -c, heredoc)의 boto3 지우기
	{ label: "S3 객체 지우기 (코드)", re: /\.delete_objects?\s*\(|\.delete_bucket\s*\(|\.objects\.(?:all|filter)\([^)]*\)\.delete\s*\(/ },
	{ label: "데이터 행 지우기 (DELETE FROM)", re: /\bdelete\s+from\s+["\w.]+/i },
];

const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
let cache: { path: string; mtime: number; cfg: any } | null = null;

/** 내 설정 파일 (형식이 틀리면 기본값: 확인 켬) */
function settings(): any {
	const p = process.env.PI_COPILOT_USER_CONFIG || join(agentDir, "bridge.json");
	try {
		const mtime = statSync(p).mtimeMs;
		if (cache && cache.path === p && cache.mtime === mtime) return cache.cfg;
		const cfg = JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
		cache = { path: p, mtime, cfg: cfg && typeof cfg === "object" ? cfg : {} };
		return cache.cfg;
	} catch {
		return {};
	}
}

function regexps(list: unknown): RegExp[] {
	if (!Array.isArray(list)) return [];
	const out: RegExp[] = [];
	for (const s of list) {
		try {
			out.push(new RegExp(String(s), "i"));
		} catch {}
	}
	return out;
}

// ---------------------------------------------------------------------------------------------------------------
// 셸 명령 분석: 따옴표 안의 글(echo "rm -rf ..." 등)이나 heredoc 본문(cat <<'EOF' 로 파일 쓰기)은 실행되는 명령이 아니므로
// 명령 자리(줄 맨 앞, ; && || | 뒤 등)의 낱말만 본다. 실제로 실행되는 글은 안까지 본다:
// bash -c "...", eval, ssh 호스트 '...', su -c, cmd /c, $(...), `...`, bash <<EOF 본문.
// python -c, node -e 같은 인라인 코드와 powershell 명령은 위의 RULES(글자 패턴)로 본다.
// 분석 중 오류가 나면 전체 글을 RULES 로 본다 (놓치는 것보다 한 번 더 묻는 쪽).
// ---------------------------------------------------------------------------------------------------------------

/** 데이터베이스 삭제·행 지우기·rmtree 는 SQL·코드 문자열 안에 있으므로 따옴표와 관계없이 전체 글에서 본다 */
const CONTENT_RULES = RULES.filter((r) => /데이터베이스|DELETE FROM|rmtree/.test(r.label));
const S3_LABEL = "S3·객체 저장소 지우기";
const LABEL = {
	rm: RULES[0].label,
	find: RULES[1].label,
	win: RULES[2].label,
	push: RULES[4].label,
	discard: RULES[5].label,
	branch: RULES[6].label,
	perm: RULES[7].label,
	system: RULES[8].label,
	kube: RULES[9].label,
	pipe: RULES[10].label,
	pkg: RULES[11].label,
	sudo: RULES[12].label,
	remote: RULES[14].label,
};

/** glab·gh 의 하위 명령 가운데 보기만 하는 것 (나머지 mr merge, pr create, release create, repo delete, ci run 등은 원격 저장소를 바꿈) */
const READ_VERBS = new Set(["list", "ls", "view", "show", "diff", "status", "checkout", "co", "clone", "browse", "search", "trace", "lint", "help", "checks", "watch", "get", "download"]);
const WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/;
/** -X POST, -XPOST, --request=PUT, --method DELETE 의 HTTP 방법 (대문자). 없으면 null */
function httpMethod(args: string[]): string | null {
	for (let i = 0; i < args.length; i++) {
		const m = args[i].match(/^(?:-X|--request|--method)(?:=?(.+))?$/);
		if (m) return (m[1] || args[i + 1] || "").toUpperCase();
	}
	return null;
}
/** glab·gh 로 원격 저장소를 바꾸는지 (api 는 쓰는 방법이거나 -f 같은 필드가 있으면: 그때 기본 방법이 POST) */
function repoWrite(args: string[]): boolean {
	const w = args.filter((a) => !a.startsWith("-"));
	if (!w.length || ["auth", "config", "alias", "completion", "version", "help", "extension"].includes(w[0])) return false;
	if (w[0] === "api") {
		const m = httpMethod(args);
		return m ? WRITE_METHOD.test(m) : args.some((a) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a));
	}
	return w.length > 1 && !READ_VERBS.has(w[1]);
}
/** curl·wget·http 로 GitLab(/api/v4/)·GitHub API 에 쓰기 (POST·PUT·PATCH·DELETE, 데이터를 보내면 POST).
 *  다른 주소의 POST(모델 서빙 /v1/models/...:predict 등)는 보지 않음 */
function apiWrite(name: string, args: string[]): boolean {
	if (!args.some((a) => /\/api\/v4\/|api\.github\.com/.test(a))) return false;
	const m = httpMethod(args);
	if (m) return WRITE_METHOD.test(m);
	if (name === "http" || name === "https") return WRITE_METHOD.test((args.find((a) => !a.startsWith("-")) || "").toUpperCase()); // httpie: http POST 주소
	return args.some((a) => /^(-d|--data(-raw|-binary|-urlencode)?|-F|--form|--json|-T|--upload-file|--post-data|--post-file)(=|$)/.test(a) || /^-d./.test(a));
}

/** S3·객체 저장소를 지우는 명령 (aws s3 rm·rb, aws s3api delete-*, mc rm·rb, s3cmd del·rm·rb, rclone delete·purge, gsutil rm, hdfs dfs -rm).
 *  aws 는 서비스 앞의 전역 옵션(--endpoint-url 값 등)을 건너뛰고 본다 */
function objectDelete(name: string, args: string[]): boolean {
	const pos = args.filter((a) => !a.startsWith("-"));
	// 옮기기(mv·move)는 원본을 지우고, 맞추기(sync --delete, rclone sync, mc mirror --remove, gsutil rsync -d)는 대상에만 있는 것을 지운다
	if (name === "aws") {
		const i = args.findIndex((a) => a === "s3" || a === "s3api");
		const sub = i >= 0 ? args[i + 1] || "" : "";
		return i >= 0 && (args[i] === "s3" ? /^(rm|rb|mv)$/.test(sub) || (sub === "sync" && args.includes("--delete")) : /^delete-(object|objects|bucket)$/.test(sub));
	}
	if (name === "mc") return /^(rm|rb|mv)$/.test(pos[0] || "") || (pos[0] === "mirror" && args.some((a) => /^--remove$/.test(a)));
	if (name === "s3cmd") return /^(del|rm|rb|delete|mv)$/.test(pos[0] || "") || (pos[0] === "sync" && args.includes("--delete-removed"));
	if (name === "rclone") return /^(delete|deletefile|purge|rmdir|rmdirs|sync|move|moveto)$/.test(pos[0] || "");
	if (name === "gsutil") {
		const s = args.filter((a) => !/^-[mq]$/.test(a));
		return /^(rm|mv)$/.test(s[0] || "") || (s[0] === "rsync" && s.some((a) => /^-[a-zA-Z]*d/.test(a)));
	}
	if (name === "hdfs") return pos[0] === "dfs" && args.some((a) => /^-rm(r|dir)?$/.test(a));
	return false;
}

/** PowerShell 을 실행하는 명령: 인자(-Command, ps1 -c)와 heredoc 본문(ps1 <<'EOF', powershell -Command - <<EOF)을 글자 패턴으로 본다.
 *  ps1 은 키트의 bin/ps1 (Git Bash 에서 PowerShell 스크립트를 깨짐 없이 실행) */
const POWERSHELLS = new Set(["powershell", "pwsh", "ps1"]);

/** 인라인 코드(python -c 등)·powershell 명령: 글자 패턴으로 */
const legacy = (code: string): string | null => {
	for (const r of RULES) if (r.re.test(code)) return r.label;
	return null;
};

/** guard_allow 에 맞는 단순 명령 (낱말을 빈칸으로 이은 글에 맞춰 봄): 그 명령만 묻지 않는다 */
const allowed = (words: string[], allow: RegExp[]) => allow.length > 0 && allow.some((re) => re.test(words.join(" ")));

function checkSimple(words: string[], depth: number, allow: RegExp[]): string | null {
	const { rest, sudo } = strip(words);
	if (!rest.length) return sudo ? LABEL.sudo : null;
	const name = base(rest[0]).replace(/[0-9.]+$/, (m) => (/^(python|pip)/.test(base(rest[0])) ? "" : m));
	const args = rest.slice(1);
	const flag = (re: RegExp) => args.some((a) => re.test(a));
	let why: string | null = null;
	if (name === "rm" && flag(/^-[a-zA-Z]*[rR][a-zA-Z]*$|^--recursive$/)) why = LABEL.rm;
	else if ((name === "rmdir" || name === "rd") && flag(/^\/s$/i)) why = LABEL.win;
	else if ((name === "del" || name === "erase") && flag(/^\/s$/i)) why = LABEL.win;
	else if (name === "remove-item" && flag(/^-recurse$/i)) why = LABEL.win;
	else if (name === "find") {
		const ex = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
		if (flag(/^-delete$/) || (ex >= 0 && ex + 1 < args.length && base(args[ex + 1]) === "rm")) why = LABEL.find;
	} else if (name === "git") {
		let k = 0;
		while (k < args.length && args[k].startsWith("-")) k += /^-(C|c)$|^--(git-dir|work-tree|namespace)$/.test(args[k]) ? 2 : 1;
		const sub = args[k];
		const a = args.slice(k + 1);
		const has = (re: RegExp) => a.some((x) => re.test(x));
		if (sub === "push") why = LABEL.push;
		else if (sub === "reset" && has(/^--hard$/)) why = LABEL.discard;
		else if (sub === "clean" && has(/^-[a-zA-Z]*f|^--force$/)) why = LABEL.discard;
		else if (sub === "checkout" && (has(/^\.$/) || has(/^(-f|--force)$/))) why = LABEL.discard;
		else if (sub === "restore" && has(/^\.$/) && !(has(/^(--staged|-S)$/) && !has(/^(--worktree|-W)$/))) why = LABEL.discard;
		else if (sub === "stash" && (a[0] === "drop" || a[0] === "clear")) why = LABEL.discard;
		else if (sub === "branch" && (has(/^-[a-zA-Z]*D/) || (has(/^(-d|--delete)$/) && has(/^(-f|--force)$/)))) why = LABEL.branch;
	} else if ((name === "chmod" || name === "chown" || name === "chgrp") && flag(/^-[a-zA-Z]*R|^--recursive$/)) why = LABEL.perm;
	else if (/^mkfs/.test(name) || name === "diskpart") why = LABEL.system;
	else if (name === "dd" && flag(/^of=\/dev\//)) why = LABEL.system;
	else if (["shutdown", "reboot", "poweroff", "halt"].includes(name)) why = LABEL.system;
	else if (name === "format" && flag(/^[a-zA-Z]:$/)) why = LABEL.system;
	else if (name === "kubectl" && flag(/^delete$/)) why = LABEL.kube;
	else if (name === "helm" && flag(/^(uninstall|delete|del|un)$/)) why = LABEL.kube;
	else if ((name === "pip" || name === "pip3") && flag(/^uninstall$/)) why = LABEL.pkg;
	else if ((name === "python" || name === "py") && args[0] === "-m" && /^pip/.test(args[1] || "") && args.includes("uninstall")) why = LABEL.pkg;
	else if (["conda", "mamba", "micromamba"].includes(name) && (flag(/^(remove|uninstall)$/) || (args.includes("env") && args.includes("remove")))) why = LABEL.pkg;
	else if (name === "npm" && flag(/^(uninstall|un|rm|remove|r)$/) && flag(/^(-g|--global)$/)) why = LABEL.pkg;
	else if ((name === "glab" || name === "gh") && repoWrite(args)) why = LABEL.remote;
	else if (["curl", "wget", "http", "https"].includes(name) && apiWrite(name, args)) why = LABEL.remote;
	else if (objectDelete(name, args)) why = S3_LABEL;
	if (why) return why;
	// 안에서 실행되는 글
	if (SHELLS.has(name)) {
		const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
		if (c >= 0 && c + 1 < args.length) return analyze(args[c + 1], depth + 1, allow) || (sudo ? LABEL.sudo : null);
	}
	if (name === "eval") return analyze(args.join(" "), depth + 1, allow) || (sudo ? LABEL.sudo : null);
	if (name === "su") {
		const c = args.findIndex((a) => a === "-c" || a === "--command");
		if (c >= 0 && c + 1 < args.length) return analyze(args[c + 1], depth + 1, allow) || LABEL.sudo;
	}
	if (name === "ssh") {
		let k = 0;
		while (k < args.length && args[k].startsWith("-")) k += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[k]) ? 2 : 1;
		const remote = args.slice(k + 1).join(" ");
		if (remote) {
			const r = analyze(remote, depth + 1, allow);
			if (r) return r;
		}
	}
	if (name === "cmd") {
		const c = args.findIndex((a) => /^\/[ckCK]$/.test(a));
		if (c >= 0) {
			const r = analyze(args.slice(c + 1).join(" "), depth + 1, allow) || legacy(args.slice(c + 1).join(" "));
			if (r) return r;
		}
	}
	if (POWERSHELLS.has(name)) {
		const r = legacy(args.join(" "));
		if (r) return r;
	}
	const ip = INTERP[name];
	if (ip) {
		const c = args.findIndex((a) => ip.test(a));
		if (c >= 0 && c + 1 < args.length) {
			const r = legacy(args[c + 1]);
			if (r) return r;
		}
	}
	return sudo ? LABEL.sudo : null;
}

function analyze(src: string, depth = 0, allow: RegExp[] = []): string | null {
	if (depth > 5) return legacy(src);
	const p = parseShell(src);
	for (const s of p.nested) {
		const r = analyze(s, depth + 1, allow);
		if (r) return r;
	}
	for (const pl of p.pipelines) {
		for (const cmd of pl) {
			if (allowed(cmd.words, allow)) continue;
			const r = checkSimple(cmd.words, depth, allow);
			if (r) return r;
		}
		// 받은 것을 바로 셸로: curl ... | sh (guard_allow 에 맞는 명령은 빼고)
		const names = pl.map((cmd) => {
			const s = strip(cmd.words).rest;
			return s.length && !allowed(cmd.words, allow) ? base(s[0]) : "";
		});
		const f = names.findIndex((n) => n === "curl" || n === "wget");
		if (f >= 0 && names.slice(f + 1).some((n) => SHELLS.has(n))) return LABEL.pipe;
	}
	// heredoc 본문: 셸에 넘기면(bash <<EOF, cat <<EOF | bash) 명령으로, 인터프리터에 넘기면 코드로 본다
	// (cat <<EOF > 파일 처럼 파일로 쓰는 것은 보지 않음)
	for (const h of p.heredocs) {
		const s = strip(h.words).rest;
		const names = [s.length ? base(s[0]) : ""];
		for (const cmd of p.pipelines[h.pipe] || []) {
			const r = strip(cmd.words).rest;
			if (r.length) names.push(base(r[0]));
		}
		if (names.some((n) => SHELLS.has(n) || n === "ssh")) {
			const r = analyze(h.body, depth + 1, allow);
			if (r) return r;
		} else if (names.some((n) => INTERP[n.replace(/[0-9.]+$/, "")] || POWERSHELLS.has(n) || ["psql", "mysql", "sqlite3"].includes(n))) {
			const r = legacy(h.body);
			if (r) return r;
		}
	}
	return null;
}

/** 확인이 필요한 bash 명령이면 그 이유, 아니면 null.
 *  guard_allow 는 단순 명령마다 맞춰 본다: "git push origin feature/x && rm -rf ~/p" 에서 git push 만 빼고 rm 은 묻는다 */
/** 글을 찾거나 보여 주기만 하는 명령뿐인지: 이때는 SQL·코드 문자열 규칙(DELETE FROM 등)을 보지 않는다.
 *  릴리스 전 검토: "rg -n 'delete from users' .", git commit -m "fix: delete from list" 도 묻고 계획 모드에서는 막혔음.
 *  psql·python 등 실행하는 것이 하나라도 있으면(파이프 포함) 그대로 본다 */
const TEXT_CMDS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "echo", "printf", "cat", "head", "tail", "less", "more", "wc",
	"sort", "uniq", "cut", "tr", "jq", "yq", "find", "ls"]);
export function textOnly(command: string): boolean {
	try {
		const p = parseShell(command);
		const all = p.pipelines.flat();
		if (!all.length || p.nested.length || p.heredocs.length) return false;
		return all.every((s) => {
			const { rest } = strip(s.words);
			if (!rest.length) return true;
			const name = base(rest[0]);
			if (name === "git") return /^(commit|log|show|grep|diff|blame|status)$/.test(rest.find((a, i) => i > 0 && !a.startsWith("-")) || "");
			if (name === "find") return !rest.some((a) => /^-(delete|exec|execdir|ok|okdir)$/.test(a));
			return TEXT_CMDS.has(name);
		});
	} catch {
		return false;
	}
}

/** 명령의 단순 명령이 모두 guard_allow 에 맞는지 (안에서 실행되는 글·heredoc 이 있으면 아니라고 봄) */
export function allAllowed(command: string, allow: RegExp[]): boolean {
	if (!allow.length) return false;
	try {
		const p = parseShell(command);
		const all = p.pipelines.flat();
		return !!all.length && !p.nested.length && !p.heredocs.length && all.every((s) => allowed(s.words, allow));
	} catch {
		return false;
	}
}

export function checkCommand(command: string, cfg: any = {}): string | null {
	const allow = regexps(cfg.guard_allow);
	let why: string | null;
	try {
		// 모든 명령이 guard_allow 에 맞으면(안에서 실행되는 글·heredoc 없이) 아래의 글자 패턴(guard_patterns 등)도 보지 않음
		if (allAllowed(command, allow)) return null;
		why = analyze(command, 0, allow);
	} catch {
		why = legacy(command); // 분석 실패: 전체 글을 글자 패턴으로
	}
	if (!why && !textOnly(command)) for (const r of CONTENT_RULES) if (r.re.test(command)) return r.label;
	if (why) return why;
	if (regexps(cfg.guard_patterns).some((re) => re.test(command))) return "직접 지정한 명령 (guard_patterns)";
	return null;
}

const slash = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
const inside = (p: string, base: string) => {
	const a = p.toLowerCase();
	const b = slash(base).toLowerCase();
	return a === b || a.startsWith(b === "/" ? "/" : b + "/");
};

type WorkDir = { remote: boolean; cwd: string; home?: string };

/** 작업 폴더 밖의 파일이면 그 절대 경로, 아니면 null. jupyter 모드는 jupyter.ts 가 알려 주는 노트북 작업 폴더 기준.
 *  경로는 pi 의 도구처럼 정리해서 본다 (lib/paths.ts: 맨 앞 @, 특수 공백, file://, /c/... /mnt/c/... /cygdrive/c/...) */
export function outsidePath(path: string, wd: WorkDir): string | null {
	let s = cleanPath(path).trim().replace(/\\/g, "/");
	if (!s) return null;
	const temps = [tmpdir(), "/tmp", process.env.TEMP || "", process.env.TMP || ""].filter(Boolean);
	if (wd.remote && !isPcAbsolute(s)) {
		const home = wd.home || "/home/jovyan";
		if (s === "~" || s.startsWith("~/")) s = home + s.slice(1);
		const abs = posix.resolve(wd.cwd, s);
		return inside(abs, wd.cwd) || inside(abs, "/tmp") ? null : abs;
	}
	// jupyter 모드라도 C:/... 나 //서버/... 는 PC 의 파일 (도구도 PC 에 씀): 노트북 작업 폴더 밖이므로 PC 임시 폴더만 괜찮음
	if (wd.remote) {
		const abs = slash(win32.resolve(s));
		return temps.some((t) => inside(abs, t)) ? null : abs;
	}
	s = windowsDrivePath(s);
	if (s === "~" || s.startsWith("~/")) s = slash(homedir()) + s.slice(1);
	const abs = slash(resolve(wd.cwd, s));
	return inside(abs, wd.cwd) || temps.some((t) => inside(abs, t)) ? null : abs;
}

const workDir = (): WorkDir => (globalThis as any).__piWorkDir || { remote: false, cwd: process.cwd() };

// ----------------------------------------------------------------------------------------------------------------------------------------
// 쓰기 허용 목록 (guard_write_allow + PI_WRITE_ALLOW)과 세션 허용 — 2026-12-05 설계 P0-2
//  허용 목록은 원본 경로와 realpath 정규화 본을 함께 넣어 심볼릭 링크 우회·오차를 막는다. 세션 허용은 세션이 새로 시작될 때 비워진다.
//  원격 실경로는 캐시 없이 매번 노트북에 묻는다. 물을 수 없으면 ok=false(실경로 미확인) — 허용 목록·세션 허용으로 인정하지 않는다.
let realWarned = false; // 중계 서버가 없으면 같은 경로를 계속 묻지 않듯, 경고를 매번 찍지 않음
/** 논리 절대 경로의 실경로와 확인 여부 (P0-2 논리/실경로 이중 검사). 로컬은 realpathSync 로 항상 확인된다 (ok=true).
 *  원격(노트북)은 노트북에서 realpath 를 매번 묻는다(캐시 없음 — 세션 안에 심볼릭 링크가 다시 지정돼도 바로 반영).
 *  물을 수 없거나 실패하면 ok=false 로 논리 경로를 그대로 돌려준다 — '실경로 미확인'이라는 표시이고, 경고는 realWarned 로 한 번만 난다 */
export async function realPathState(abs: string, wd: WorkDir = workDir()): Promise<{ real: string; ok: boolean }> {
	const p = slash(String(abs ?? ""));
	if (!p) return { real: p, ok: true };
	if (!wd.remote) return { real: resolveRealPath(p), ok: true }; // 로컬은 기존대로 매번 realpathSync — 항상 확인됨
	try {
		const r = await nbRun(`realpath -e -- ${shq(p)} 2>/dev/null || realpath -- ${shq(p)}`, wd.home || "/");
		const out = r.code === 0 ? slash(r.out.trim()) : "";
		if (out) return { real: out, ok: true }; // 매번 묻는다 (캐시 없음) — 세션 안 심볼릭 링크 재지정도 바로 반영
		if (!realWarned) {
			realWarned = true;
			console.error(`[guard] 노트북 실경로를 확인할 수 없어 논리 경로로만 봅니다 (같은 안내는 한 번만): 조회 실패 (${p})`);
		}
		return { real: p, ok: false }; // 실경로 미확인 — 허용 목록·세션 허용으로 인정하지 않음
	} catch (e) {
		if (!realWarned) {
			realWarned = true;
			console.error(`[guard] 노트북 실경로를 확인할 수 없어 논리 경로로만 봅니다 (같은 안내는 한 번만): ${(e as Error).message}`);
		}
		return { real: p, ok: false }; // 실경로 미확인 — 허용 목록·세션 허용으로 인정하지 않음
	}
}
/** 실경로만 필요할 때 (조회 실패 시에는 논리 경로가 그대로 돌아온다). 확인 여부가 필요하면 realPathState 를 쓰라 */
export const realPathOf = async (abs: string, wd: WorkDir = workDir()): Promise<string> => (await realPathState(abs, wd)).real;
/** 존재하면 실경로, 없으면 존재하는 가장 깊은 상위 폴더의 실경로에 남은 경로를 붙여 돌려준다 (실패하면 그대로) */
export function resolveRealPath(p: string): string {
	const orig = slash(String(p ?? ""));
	try {
		if (existsSync(orig)) return slash(realpathSync(orig));
		let up = orig;
		const rest: string[] = [];
		while (up !== "/" && !existsSync(up)) {
			rest.unshift(posix.basename(up));
			up = posix.dirname(up);
		}
		return slash(posix.join(realpathSync(up), ...rest));
	} catch {
		return orig;
	}
}
/** guard_write_allow + PI_WRITE_ALLOW 허용 폴더들 (실행하는 곳의 절대 경로와 실경로 본을 함께. 원격은 노트북에서 realpath 를 묻는다) */
export async function writeAllowRoots(list: unknown, wd: WorkDir = workDir()): Promise<string[]> {
	const given = [...(Array.isArray(list) ? (list as unknown[]) : []), ...(process.env.PI_WRITE_ALLOW || "").split(delimiter)];
	const out: string[] = [];
	for (const p of given) {
		if (typeof p !== "string" || !p.trim()) continue;
		const a = absPath(p, wd, wd.remote ? wd.home || "/home/jovyan" : slash(homedir()));
		if (!out.includes(a)) out.push(a);
		const r = await realPathOf(a, wd);
		if (r !== a && !out.includes(r)) out.push(r);
	}
	return out;
}
/** 허용 목록에 있는지 (abs·realAbs 둘 다 허용일 때만 true 가 되도록 바깥에서 두 번 부름) */
export const isWriteAllowed = (abs: string, roots: string[]): boolean => !!roots.length && roots.some((r) => inside(abs, r));
/** 세션 단위 허용 (창에서 '항상 허용'을 고른 파일·폴더). session_start(non-reload) 에서 비운다 */
export const sessionAllowFiles = new Set<string>();
export const sessionAllowDirs = new Set<string>();
/** 너무 넓은 폴더가 '이 폴더 항상 허용'이 되면 안 된다 (홈·루트·작업 폴더의 상위 등): true 면 선택지 숨김 */
export function isBroadDir(dir: string, wd: WorkDir): boolean {
	const d = slash(String(dir ?? "")).toLowerCase();
	const home = slash(wd.remote ? wd.home || "/home/jovyan" : homedir()).toLowerCase();
	if (!d || d === "/" || d === "/home" || d === home || d === slash(dirname(slash(wd.cwd))).toLowerCase()) return true;
	if (["/tmp", "/etc", "/usr", "/var", "/data", "/opt", "/srv", "/mnt", "/root", "/boot", "/run"].includes(d) || /^[a-z]:\/?$/.test(d)) return true;
	return inside(slash(wd.cwd).toLowerCase(), d); // 작업 폴더를 감싸는 모든 상위 폴더
}

// ---------------------------------------------------------------------------------------------------------------
// 읽기 전용 폴더 (guard_readonly): 운영 소스처럼 사람이 정한 절차로만 바꾸는 폴더. 지침에만 적으면 모델이 지나치므로 실행 전에 묻는다.
// 묻는 것: 그 안의 파일 쓰기·고치기(write·edit), 그 안으로 리다이렉트·복사·이동·sed -i 등, 그 폴더의 git 저장소를 바꾸는 명령,
// 그 폴더 안에서(cd 로 들어가서) 보기만 하는 명령이 아닌 것 (스크립트·프로그램은 그 폴더나 운영 데이터를 바꿀 수 있음)
// ---------------------------------------------------------------------------------------------------------------

/** 도구가 받은 경로 -> 명령을 실행하는 곳의 절대 경로 (jupyter 모드는 노트북 경로, PC 는 C:/... 형식). cwd 는 상대 경로의 기준 */
export function absPath(path: string, wd: WorkDir, cwd = wd.cwd): string {
	let s = cleanPath(path).trim().replace(/\\/g, "/").replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, "~");
	if (wd.remote && !isPcAbsolute(s)) {
		if (s === "~" || s.startsWith("~/")) s = (wd.home || "/home/jovyan") + s.slice(1);
		return posix.resolve(cwd, s);
	}
	if (wd.remote) return slash(win32.resolve(s));
	s = windowsDrivePath(s);
	if (s === "~" || s.startsWith("~/")) s = slash(homedir()) + s.slice(1);
	return slash(resolve(cwd, s));
}

/** guard_readonly 의 폴더들 (실행하는 곳의 절대 경로) */
export function readonlyRoots(list: unknown, wd: WorkDir): string[] {
	if (!Array.isArray(list)) return [];
	return list.filter((p) => typeof p === "string" && p.trim()).map((p) => absPath(p, wd, wd.remote ? wd.home || "/home/jovyan" : slash(homedir())));
}

/** 읽기 전용 폴더 안에서 실행해도 되는 보기만 하는 명령 (find -exec·sed -i·awk -i inplace·env 명령 은 아래에서 뺌) */
const LOOK = new Set(["ls", "ll", "la", "dir", "cat", "bat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag",
	"find", "fd", "wc", "diff", "cmp", "stat", "file", "tree", "du", "df", "pwd", "echo", "printf", "which", "type", "sort", "uniq",
	"cut", "tr", "awk", "gawk", "sed", "jq", "yq", "md5sum", "sha1sum", "sha256sum", "basename", "dirname", "realpath", "readlink",
	"date", "test", "[", "true", "false", "column", "nl", "xxd", "od", "strings", "zcat", "zgrep", "env", "printenv", "id", "whoami",
	"hostname", "uname",
	// 셸의 반복·분기 틀 (그 안의 명령은 따로 본다: do·then 뒤는 strip 이 넘김). 릴리스 전 검토: 'for f in *.py; do wc -l "$f"; done' 이 막혔음
	"for", "select", "case", "esac", "done", "fi", "read", "[[", "]]", "popd", "dirs"]);
const GIT_LOOK = new Set(["status", "log", "show", "diff", "blame", "rev-parse", "ls-files", "ls-tree", "describe", "shortlog", "grep",
	"cat-file", "whatchanged", "show-ref", "for-each-ref", "rev-list", "count-objects", "help", "version"]);

function lookOnly(name: string, args: string[]): boolean {
	if (!LOOK.has(name)) return false;
	if (name === "find") return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint\w*|fls)$/.test(a));
	if (name === "sed") return !args.some((a) => /^--in-place/.test(a) || /^-[^-]*i/.test(a));
	if (name === "awk" || name === "gawk") return !args.some((a, i) => a === "-iinplace" || (a === "-i" && args[i + 1] === "inplace"));
	if (name === "env") return args.every((a) => a.startsWith("-") || /^[A-Za-z_]\w*=/.test(a)); // env 명령 -> 그 명령을 실행
	return true;
}

/** git 하위 명령이 저장소(작업 트리·브랜치·설정)를 바꾸지 않는지 */
function gitLook(sub: string | undefined, a: string[]): boolean {
	if (!sub) return true;
	if (GIT_LOOK.has(sub)) return true;
	if (sub === "reflog") return !a.some((x) => /^(expire|delete)$/.test(x));
	if (sub === "stash") return a[0] === "list" || a[0] === "show";
	if (sub === "config") return a.some((x) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(x));
	if (["branch", "tag", "remote"].includes(sub))
		return a.every((x) => x.startsWith("-") && !/^-(d|D|m|M|c|C|f|u)$|^--(delete|move|copy|force|set-upstream|unset-upstream|edit)/.test(x));
	return false;
}

/** 명령이 경로에 쓰는 대상 (리다이렉트는 따로). cp·mv 의 대상, tee·touch·mkdir·rm 의 파일, sed -i 의 파일 등 */
function writeTargets(name: string, args: string[]): string[] {
	const pos = args.filter((a) => !a.startsWith("-"));
	const opt = (re: RegExp): string | null => {
		const i = args.findIndex((a) => re.test(a));
		if (i < 0) return null;
		const m = args[i].match(/=(.+)$/);
		return m ? m[1] : args[i + 1] ?? null;
	};
	switch (name) {
		case "cp": case "mv": case "rsync": case "install": case "ln": case "scp": {
			const t = opt(/^(-t|--target-directory)(=|$)/);
			// mv 와 rsync --remove-source-files 는 원본 자리도 바꾼다 (읽기 전용 폴더 밖으로 옮기기)
			if (name === "mv" || (name === "rsync" && args.includes("--remove-source-files"))) return t ? [...pos, t] : pos;
			return t ? [t] : pos.length > 1 ? [pos[pos.length - 1]] : [];
		}
		case "tee": case "touch": case "mkdir": case "rm": case "rmdir": case "unlink": case "truncate": case "shred":
			return pos;
		case "chmod": case "chown": case "chgrp":
			return pos.slice(1);
		case "sed": case "perl":
			return args.some((a) => /^--in-place/.test(a) || /^-[^-]*i/.test(a)) ? pos.slice(1) : [];
		case "tar": {
			const c = opt(/^(-C|--directory)(=|$)/);
			return c && args.some((a) => /^(-?[a-zA-Z]*x[a-zA-Z]*|--extract|--get)$/.test(a)) ? [c] : [];
		}
		case "unzip": {
			const d = opt(/^-d$/);
			return d ? [d] : [];
		}
		case "dd":
			return args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
		case "curl": {
			const o = opt(/^(-o|--output)(=|$)/);
			return o ? [o] : [];
		}
		case "wget": {
			const o = opt(/^(-O|--output-document)(=|$)/);
			return o ? [o] : [];
		}
	}
	return [];
}

/** bash 명령이 읽기 전용 폴더를 바꿀 수 있으면 그 이유, 아니면 null. cd 로 옮겨 간 폴더를 기준으로 상대 경로를 푼다.
 *  P0-2 이중 검사: 논리 경로가 안 걸려도 실경로(원격은 노트북 실경로)가 읽기 전용 폴더 안에 걸리면 막는다 */
export async function readonlyRisk(command: string, roots: string[], wd: WorkDir, depth = 0): Promise<string | null> {
	if (!roots.length) return null;
	const ro = async (p: string) => {
		const hit = roots.find((r) => inside(p, r));
		if (hit) return hit;
		const real = await realPathOf(p, wd); // 논리 경로는 안 걸렸을 때만 실경로를 묻는다
		return real === p ? null : roots.find((r) => inside(real, r)) || null;
	};
	let parsed: ReturnType<typeof parseShell>;
	try {
		parsed = parseShell(command);
	} catch {
		return null;
	}
	let cwd = wd.cwd;
	// 이유에는 논리 경로와 다른 실경로도 남긴다 (왜 막혔는지 사용자가 볼 수 있게)
	const tag = async (p: string) => { const r = await realPathOf(p, wd); return r === p ? "" : ` → 실경로 ${r}`; };
	for (const pl of parsed.pipelines)
		for (const cmd of pl) {
			for (const r of cmd.redirects) {
				const a = absPath(r, wd, cwd);
				if (await ro(a)) return `읽기 전용 폴더에 쓰기 (> ${a}${await tag(a)})`;
			}
			const { rest } = strip(cmd.words);
			if (!rest.length) continue;
			const name = base(rest[0]);
			const args = rest.slice(1);
			if (name === "cd" || name === "pushd") {
				const t = args.find((a) => !a.startsWith("-"));
				cwd = t ? absPath(t, wd, cwd) : wd.remote ? wd.home || "/home/jovyan" : slash(homedir());
				continue;
			}
			for (const t of writeTargets(name, args)) {
				const a = absPath(t, wd, cwd);
				if (await ro(a)) return `읽기 전용 폴더에 쓰기 (${name} ${a}${await tag(a)})`;
			}
			// find 시작 폴더가 읽기 전용이고 -exec·-delete 로 바꾸는 것 ('find ~/work/app-prod -name x -exec sed -i … {} +')
			if (name === "find" && args.some((a) => /^-(delete|exec|execdir|ok|okdir)$/.test(a))) {
				const starts = args.slice(0, Math.max(0, args.findIndex((a) => /^[-(!]/.test(a)))) || [];
				const hit = await (async () => { for (const s of (starts.length ? starts : ["."]).map((s) => absPath(s, wd, cwd))) if (await ro(s)) return s; return null; })();
				if (hit) return `읽기 전용 폴더에서 find 로 바꾸기 (${hit})`;
			}
			// xargs 로 넘긴 파일을 바꾸는 명령: 앞 명령이 읽기 전용 폴더의 파일을 고르면 ('grep -l x ~/work/app-prod/*.py | xargs sed -i …')
			if (cmd.words.some((w) => base(w) === "xargs") && XARGS_WRITERS.has(name) && (name !== "sed" && name !== "perl" || args.some((a) => /^--in-place|^-[^-]*i/.test(a)))) {
				const hit = await (async () => { for (const w of pl.flatMap((s) => s.words.slice(1)).filter((x) => /[/~]/.test(x)).map((x) => absPath(x, wd, cwd))) if (await ro(w)) return w; return null; })();
				if (hit) return `읽기 전용 폴더의 파일을 xargs 로 바꾸기 (${name}: ${hit})`;
			}
			if (name === "git") {
				let k = 0;
				let dir = cwd;
				while (k < args.length && args[k].startsWith("-")) {
					const m = args[k].match(/^--(git-dir|work-tree)=(.+)$/);
					if (args[k] === "-C" && args[k + 1]) {
						dir = absPath(args[k + 1], wd, dir);
						k += 2;
					} else if (m) {
						if (await ro(absPath(m[2], wd, dir))) dir = absPath(m[2], wd, dir);
						k++;
					} else if (/^--(git-dir|work-tree)$/.test(args[k]) && args[k + 1]) {
						if (await ro(absPath(args[k + 1], wd, dir))) dir = absPath(args[k + 1], wd, dir);
						k += 2;
					} else k += /^-c$|^--namespace$/.test(args[k]) ? 2 : 1;
				}
				if ((await ro(dir)) && !gitLook(args[k], args.slice(k + 1))) return `읽기 전용 폴더의 git 저장소 바꾸기 (git ${args[k] || ""}: ${dir})`;
				// git clone·init·worktree add 로 읽기 전용 폴더 안에 만들기
				if (/^(clone|init|worktree)$/.test(args[k] || "")) {
					const pos = args.slice(k + 1).filter((a) => !a.startsWith("-"));
					const target = args[k] === "worktree" ? (pos[0] === "add" ? pos[1] : undefined) : args[k] === "clone" ? pos[1] : pos[0];
					if (target && (await ro(absPath(target, wd, dir)))) return `읽기 전용 폴더에 git ${args[k]} (${absPath(target, wd, dir)})`;
				}
				continue;
			}
			// make -C <폴더> 는 그 폴더에서 실행
			if (name === "make") {
				const i = args.findIndex((a) => a === "-C" || a.startsWith("--directory"));
				const d = i < 0 ? null : args[i].includes("=") ? args[i].split("=")[1] : args[i + 1];
				const hit = d ? await ro(absPath(d, wd, cwd)) : null;
				if (hit) return `읽기 전용 폴더(${hit}) 안에서 실행 (make -C)`;
			}
			if (SHELLS.has(name) && depth < 3) {
				const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
				if (c >= 0 && c + 1 < args.length) {
					const r = await readonlyRisk(args[c + 1], roots, { ...wd, cwd }, depth + 1);
					if (r) return r;
					continue;
				}
			}
			const here = await ro(cwd);
			if (here && !lookOnly(name, args)) return `읽기 전용 폴더(${here}) 안에서 실행 (${name})`;
		}
	// $(...)·`...` 안의 명령과 셸로 넘기는 heredoc 본문도 같은 규칙으로 (cd 로 옮겨 간 곳 기준). 파이썬 코드 안의 쓰기는 보지 않음 (README 6장)
	if (depth < 3) {
		for (const n of parsed.nested) {
			const r = await readonlyRisk(n, roots, { ...wd, cwd }, depth + 1);
			if (r) return r;
		}
		for (const h of parsed.heredocs)
			if (SHELLS.has(base(strip(h.words).rest[0] || ""))) {
				const r = await readonlyRisk(h.body, roots, { ...wd, cwd }, depth + 1);
				if (r) return r;
			}
	}
	return null;
}
const XARGS_WRITERS = new Set(["rm", "rmdir", "unlink", "mv", "cp", "tee", "touch", "truncate", "shred", "chmod", "chown", "chgrp", "ln",
	"install", "rsync", "sed", "perl", "dd"]);

// ---------------------------------------------------------------------------------------------------------------
// 보호 경로 (2026-11-05, Claude Code 의 보호 경로를 보고): 망가지면 저장소·셸·접속·pi 자체가 이상해지는 곳.
// 작업 폴더 안이어도 쓰기·고치기·지우기 전에 묻는다. git 명령(commit 등)이 .git 을 바꾸는 것은 보통 일이라 보지 않고,
// 파일을 직접 쓰는 것(write·edit, > .git/config, rm -rf .git, sed -i ~/.bashrc 등)만 본다
// ---------------------------------------------------------------------------------------------------------------
const SHELL_RC = new Set([".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".inputrc"]);
/** 보호 경로이면 그 까닭, 아니면 null. abs 는 absPath 의 결과 (실행하는 곳의 절대 경로, / 로 나눔) */
export function protectedPath(abs: string, wd: WorkDir): string | null {
	const p = slash(abs);
	const low = p.toLowerCase();
	if (/(^|\/)\.git(\/|$)/i.test(p)) return "git 저장소 안(.git)의 파일";
	const home = slash(wd.remote ? wd.home || "/home/jovyan" : homedir()).toLowerCase();
	const name = low.slice(low.lastIndexOf("/") + 1);
	const dir = low.slice(0, Math.max(0, low.lastIndexOf("/")));
	if (dir === home && SHELL_RC.has(name)) return `셸 시작 파일(~/${name})`;
	if (low === `${home}/.config/fish/config.fish`) return "셸 시작 파일(~/.config/fish/config.fish)";
	if (/(^|\/)(windows)?powershell\/([\w.]+_)?profile\.ps1$/.test(low)) return "PowerShell 프로필";
	if (inside(low, `${home}/.ssh`)) return "SSH 설정·키(~/.ssh)";
	if (low === `${home}/.gitconfig` || inside(low, `${home}/.config/git`)) return "git 전체 설정(~/.gitconfig)";
	// pi 설정·확장: PC 의 pi 가 쓰는 것만 (jupyter 모드의 노트북 ~/.pi 는 이 pi 의 것이 아님)
	if (!wd.remote && inside(low, slash(agentDir).toLowerCase())) return "pi 설정·확장(~/.pi/agent)";
	return null;
}

/** bash 명령이 보호 경로에 쓰면 그 까닭, 아니면 null (리다이렉트, cp·mv·tee·rm·sed -i 등의 대상. cd 를 따라 상대 경로를 풂).
 *  P0-2 이중 검사: 논리 경로와 실경로(원격은 노트북 실경로) 중 걸리는 쪽으로 이유를 돌려준다 */
export async function protectedRisk(command: string, wd: WorkDir, depth = 0): Promise<string | null> {
	let parsed: ReturnType<typeof parseShell>;
	try {
		parsed = parseShell(command);
	} catch {
		return null;
	}
	let cwd = wd.cwd;
	const hit = async (t: string, how: string) => {
		const a = absPath(t, wd, cwd);
		if (protectedPath(a, wd)) return `보호 경로: ${protectedPath(a, wd)} (${how} ${a})`;
		const real = await realPathOf(a, wd); // 논리 경로가 안 걸렸을 때만 실경로를 묻는다
		if (real !== a) {
			const w = protectedPath(real, wd);
			if (w) return `보호 경로: ${w} (${how} ${a} → 실경로 ${real})`;
		}
		return null;
	};
	for (const pl of parsed.pipelines)
		for (const cmd of pl) {
			for (const r of cmd.redirects) {
				const w = await hit(r, ">");
				if (w) return w;
			}
			const { rest } = strip(cmd.words);
			if (!rest.length) continue;
			const name = base(rest[0]);
			const args = rest.slice(1);
			if (name === "cd" || name === "pushd") {
				const t = args.find((a) => !a.startsWith("-"));
				cwd = t ? absPath(t, wd, cwd) : wd.remote ? wd.home || "/home/jovyan" : slash(homedir());
				continue;
			}
			for (const t of writeTargets(name, args)) {
				const w = await hit(t, name);
				if (w) return w;
			}
			if (SHELLS.has(name) && depth < 3) {
				const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
				if (c >= 0 && c + 1 < args.length) {
					const r = await protectedRisk(args[c + 1], { ...wd, cwd }, depth + 1);
					if (r) return r;
				}
			}
		}
	if (depth < 3) {
		for (const n of parsed.nested) {
			const r = await protectedRisk(n, { ...wd, cwd }, depth + 1);
			if (r) return r;
		}
		for (const h of parsed.heredocs)
			if (SHELLS.has(base(strip(h.words).rest[0] || ""))) {
				const r = await protectedRisk(h.body, { ...wd, cwd }, depth + 1);
				if (r) return r;
			}
	}
	return null;
}

// ---------------------------------------------------------------------------------------------------------------
// 실행하는 셸 스크립트 안: 명령 글에는 bash deploy.sh 만 보이므로 그 파일을 읽어, 되돌릴 수 없는 원격 작업만 본다
// (git push, kubectl delete·helm uninstall, glab·gh·GitLab API 로 바꾸기). 폴더 지우기 같은 것은 보지 않는다:
// build/ 를 비우는 빌드 스크립트를 돌릴 때마다 묻게 되면 결국 끄게 된다. 읽을 수 없거나 256KB 넘는 파일은 보지 않음
// ---------------------------------------------------------------------------------------------------------------

/** bash 명령이 실행하는 셸 스크립트 파일 (bash x.sh, sh -e x.sh, source x.sh, . x.sh, ./x.sh, 경로/x.sh). bash -c 는 analyze 가 봄 */
export function scriptFiles(command: string): string[] {
	const out: string[] = [];
	try {
		for (const pl of parseShell(command).pipelines)
			for (const cmd of pl) {
				const { rest } = strip(cmd.words);
				if (!rest.length) continue;
				let f: string | undefined;
				if (SHELLS.has(base(rest[0]))) {
					if (rest.slice(1).some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))) continue;
					f = rest.slice(1).find((a) => !a.startsWith("-"));
				} else if (rest[0] === "source" || rest[0] === ".") f = rest[1];
				else if (/[\\/]/.test(rest[0]) && /\.(sh|bash)$/i.test(rest[0])) f = rest[0];
				if (f && !out.includes(f)) out.push(f);
			}
	} catch {}
	return out;
}

const REMOTE_LABELS = new Set([LABEL.push, LABEL.kube, LABEL.remote, S3_LABEL]);
/** 스크립트 글에서 되돌릴 수 없는 원격 작업 (명령 자리의 낱말로. 주석·따옴표 안은 보지 않음). 없으면 null */
export function remoteRisk(src: string, depth = 0): string | null {
	try {
		const p = parseShell(src);
		for (const pl of p.pipelines)
			for (const cmd of pl) {
				const r = checkSimple(cmd.words, depth + 1, []);
				if (r && REMOTE_LABELS.has(r)) return r;
			}
		if (depth < 3) for (const s of p.nested) {
			const r = remoteRisk(s, depth + 1);
			if (r) return r;
		}
		return null;
	} catch {
		const body = src.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n");
		return RULES.find((r) => REMOTE_LABELS.has(r.label) && r.re.test(body))?.label || null;
	}
}

/** 스크립트 경로 -> 읽을 절대 경로 (jupyter 모드는 노트북 경로). 변수가 든 경로는 모르므로 null */
function scriptPath(f: string, wd: WorkDir): string | null {
	let s = cleanPath(f).trim().replace(/\\/g, "/");
	if (!s || /[$`]/.test(s)) return null;
	if (wd.remote) {
		if (isPcAbsolute(s)) return null;
		if (s === "~" || s.startsWith("~/")) s = (wd.home || "/home/jovyan") + s.slice(1);
		return posix.resolve(wd.cwd, s);
	}
	s = windowsDrivePath(s);
	if (s === "~" || s.startsWith("~/")) s = slash(homedir()) + s.slice(1);
	return resolve(wd.cwd, s);
}

/** 명령이 실행하는 셸 스크립트 안에 원격 작업이 있으면 그 이유. read 는 절대 경로 -> 글 (없거나 못 읽으면 null) */
export async function scriptRisk(command: string, wd: WorkDir, read: (abs: string) => Promise<string | null>): Promise<string | null> {
	for (const f of scriptFiles(command)) {
		const abs = scriptPath(f, wd);
		if (!abs) continue;
		let text: string | null = null;
		try {
			text = await read(abs);
		} catch {}
		if (!text || text.length > 256 * 1024) continue;
		const r = remoteRisk(text);
		if (r) return `스크립트 ${f} 안의 명령: ${r}`;
	}
	return null;
}

const readScript = (wd: WorkDir) => async (abs: string): Promise<string | null> => {
	if (wd.remote) {
		const r = (globalThis as any).__piRemoteFs;
		return r ? await r.read(abs) : null;
	}
	const st = statSync(abs);
	return st.isFile() && st.size <= 256 * 1024 ? readFileSync(abs, "utf8") : null;
};

/** 작업 폴더 밖 쓰기 확인: 대화형에서는 '이번만/이 파일 항상(세션)/이 폴더 항상(세션)/거부' 를 고르게 한다.
 *  광역 폴더(홈·루트·작업 폴더의 상위 등)에서는 '이 폴더 항상 허용' 을 숨긴다 (세션 허용 과허용 방지) */
async function askOutsideWrite(pi: any, ctx: any, what: string, why: string, path: string, realAbs: string): Promise<boolean> {
	if (!(ctx.ui as any)?.select) return !!(await ctx.ui.confirm("확인이 필요한 작업", `${what.slice(0, 1200)}\n\n이유: ${why}\n실행할까요?`));
	const wd = workDir();
	const abs = absPath(path, wd);
	const dir = dirname(abs), realDir = dirname(realAbs);
	const broad = isBroadDir(dir, wd) || isBroadDir(realDir, wd); // 넓은 폴더는 폴더 단위 세션 허용을 못 함
	const OPT_ONCE = "a) 이번만 허용";
	const OPT_FILE = "b) 이 파일 항상 허용 (이번 세션)";
	const OPT_DIR = "c) 이 폴더 항상 허용 (이번 세션)";
	const OPT_NO = "d) 거부";
	const opts = [OPT_ONCE, OPT_FILE, ...(broad ? [] : [OPT_DIR]), OPT_NO];
	const pick = await (ctx.ui as any).select(`${what.slice(0, 1200)}\n\n이유: ${why}\n어떻게 할까요?`, opts);
	if (pick === OPT_FILE) {
		sessionAllowFiles.add(abs);
		if (realAbs !== abs) sessionAllowFiles.add(realAbs);
	} else if (pick === OPT_DIR) {
		sessionAllowDirs.add(dir);
		if (realDir !== dir) sessionAllowDirs.add(realDir);
	}
	return !!pick && pick !== OPT_NO;
}

export default function (pi: ExtensionAPI) {
	// 세션이 새로 시작되면(재로드는 아님) 세션 단위 허용을 잊는다 (실경로 캐시는 없애 매번 새로 물음)
	pi.on("session_start", (ev: any) => {
		if (ev?.reason !== "reload") {
			sessionAllowFiles.clear();
			sessionAllowDirs.clear();
		}
	});
	pi.on("tool_call", async (event: any, ctx: any) => {
		const cfg = settings();
		if (cfg.guard === false) return;
		const input = event.input || {};
		const wd = workDir();
		const roots = readonlyRoots(cfg.guard_readonly, wd);
		let what = "";
		let why: string | null = null;
		let outsideWrite = false; // write/edit 가 작업 폴더 밖이라 막힌 것 (세션 허용을 물 수 있는 경우만)
		let realAbs = "", realOk = true; // write/edit 대상의 실경로와 확인 여부 (미확인이면 허용 목록·세션 허용으로 인정하지 않음)
		if (event.toolName === "bash") {
			what = String(input.command || "");
			why = checkCommand(what, cfg);
			// P0-2: 보호·읽기전용 검사는 guard_allow 통과 여부와 관계없이 항상 본다 (guard_allow 가 보호/읽기전용 경로를 우회하던 구멍 차단). 스크립트 안의 명령은 guard_allow 로 허용한 명령이면 보지 않는다
			if (!why && cfg.guard_protected !== false) why = await protectedRisk(what, wd);
			if (!why) why = await readonlyRisk(what, roots, wd);
			if (!why && !allAllowed(what, regexps(cfg.guard_allow))) {
				try {
					why = await scriptRisk(what, wd, readScript(wd));
				} catch {}
			}
		} else if ((event.toolName === "write" || event.toolName === "edit") && typeof input.path === "string") {
			const verb = event.toolName === "write" ? "파일 쓰기" : "파일 고치기";
			const abs = absPath(input.path, wd);
			// P0-2: 논리/실경로 이중 검사는 로컬뿐 아니라 원격(노트북)에서도 한다 — 원격은 노트북에서 realpath 를 묻는다. 조회 실패 시 ok=false (실경로 미확인)
			const rp = await realPathState(abs, wd); // 신규 파일은 존재하는 가장 깊은 상위 폴더의 실경로로 구함
			realAbs = rp.real;
			realOk = rp.ok;
			// 허용 목록은 두 경로가 모두 들어 있을 때만 면제 (abs && realAbs 평가 실수 금지). 실경로 미확인(조회 실패)은 확인된 셈 치지 않아 허용으로 인정하지 않는다 — 링크가 보호·외부를 가리켜도 relay 장애 중 우회되지 않음
			const allow = await writeAllowRoots(cfg.guard_write_allow, wd);
			const sess = [...sessionAllowFiles, ...sessionAllowDirs];
			const writeOk = realOk && ((isWriteAllowed(abs, allow) && isWriteAllowed(realAbs, allow)) || (isWriteAllowed(abs, sess) && isWriteAllowed(realAbs, sess)));
			// 1) 보호 경로 (논리·실경로 어느 쪽이든. 미확인일 때는 논리 경로로 계속 본다) → 2) 읽기 전용 → 3) 허용 목록이면 면제 → 4) 작업 폴더 밖 확인
			const prot = cfg.guard_protected !== false ? protectedPath(abs, wd) || (realOk ? protectedPath(realAbs, wd) : null) : null;
			const root = roots.find((r) => inside(abs, r) || (realOk && inside(realAbs, r)));
			if (prot) {
				what = `${verb}: ${abs}`;
				why = `보호 경로: ${prot}`;
			} else if (root) {
				what = `${verb}: ${abs}`;
				why = `읽기 전용 폴더(${root})의 파일 (guard_readonly)`;
			} else if (!writeOk && cfg.guard_outside_writes !== false) {
				const out = outsidePath(input.path, wd) || (realOk && realAbs !== abs ? outsidePath(realAbs, { ...wd, cwd: await realPathOf(wd.cwd, wd) }) : null);
				if (out) {
					what = `${verb}: ${out}`;
					why = `작업 폴더(${wd.cwd}) 밖의 파일`;
					outsideWrite = true;
				}
			}
		}
		if (!why) return;
		// 계획·확인 모드(modes.ts)에서는 여기서 묻지 않고 이유만 넘김: 계획 모드는 막고, 확인 모드는 바뀌는 내용과 함께 한 번에 묻는다. /review 중에도 막기만
		const mode = (globalThis as any).__piMode;
		if (mode === "plan" || mode === "ask" || (globalThis as any).__piReview === "running") {
			event.guardReason = why;
			return;
		}
		if (!ctx.hasUI) {
			return {
				block: true,
				reason:
					`이 작업은 사용자 확인이 필요한데(${why}), 물어볼 수 없는 실행 방식이라 실행하지 않았습니다: ${what.slice(0, 300)}\n` +
					"사용자에게 직접 실행을 부탁하거나 다른 방법을 쓰세요. 이 확인을 끄거나 피하는 방법(설정 바꾸기, 스크립트로 돌리기 등)은 쓰지 마세요.",
			};
		}
		const ok = outsideWrite
			? await askOutsideWrite(pi, ctx, what, why, input.path, realAbs)
			: await ctx.ui.confirm("확인이 필요한 작업", `${what.slice(0, 1200)}\n\n이유: ${why}\n실행할까요?`);
		if (ok) return;
		return {
			block: true,
			terminate: true,
			reason:
				`사용자가 이 작업의 실행을 거부했습니다 (${why}). 같은 작업을 다시 요청하지 말고, ` +
				"다른 방법을 쓰거나 사용자에게 어떻게 할지 물어보세요.",
		};
	});
}
