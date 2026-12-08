/**
 * 작업 방식 (/plan, /mode): 계획부터 세우고 승인받아 진행 / 바꿀 때마다 확인 / 자동
 *
 *  /plan            계획 모드 켜기·끄기. 켜면 파일을 바꾸거나 명령을 실행하지 않고 계획부터 세운다
 *  /plan <요청>     계획 모드로 바꾸고 바로 요청 (다른 작업 중이면 그 작업이 끝난 뒤)
 *  /mode            모드 고르기 (계획 / 확인 / 자동). /mode ask 처럼 바로 바꿀 수도 있음
 *  /review [볼 점]  고급 모델로 리뷰 (2026-10-28): 바뀐 내용(git status·diff·새 파일)을 모아 리뷰 모델(내 설정 "review_model",
 *                   Copilot 이면 기본 GPT-6, "same" 이면 지금 모델)로 같은 대화에서 한 번 검토하고 원래 모델로 돌아와 고칠지 묻는다.
 *                   리뷰하는 동안은 읽기만 (도구 4번까지). 계획 모드와 같은 방식: 고급 모델은 사용량이 적어 리뷰에만
 *
 *  - 계획: read 와 읽기 전용 명령(ls, cat, grep, git status·diff·log 등)만 실행한다. write·edit 와 그 밖의 명령은 막고
 *          LLM 에게 계획으로 적으라고 알린다. 요청마다 앞에 "[계획 모드] ..." 안내를 붙인다.
 *          계획서(계획서 폴더 docs/plans 아래의 .md, 이름에 계획·plan 이 든 .md)만은 write·edit 로 쓸 수 있다
 *          (2026-10: 계획서를 남겨 달라고 해도 '쓰기가 막혀 못 쓴다' 고 답함). 답에 단계가 없으면 그 계획서의 단계로 진행할지 묻는다.
 *          진행을 고르면 기본 모델(settings.json 의 defaultModel, 설정 "plan_execute_model" 로 바꿈, "same" 이면 그대로)로 바꿔 진행한다
 *          (고급 모델은 사용량이 적어 계획에만 쓰고 진행은 기본 모델로)
 *          번호 붙인 단계가 2개 이상인 답이 오면 "이 계획대로 진행할까요?" 를 묻고, 고른 모드(자동 또는 확인)로 바꿔
 *          진행을 요청한다. 고르지 않으면(Esc) 계획 모드 그대로 (고칠 점을 적어 보내면 됨)
 *  - 확인: 파일을 쓰거나 고치기 전, 읽기 전용이 아닌 명령을 실행하기 전에 바뀌는 내용을 보여 주고 묻는다
 *  - 자동: 묻지 않고 실행 (위험한 명령만 guard.ts 가 묻는다)
 *  - 처음 모드는 내 설정 파일 ~/.pi/agent/bridge.json 의 "default_mode": "plan" | "ask" | "auto" (기본 auto)
 *  - 진행한 계획은 단계 목록으로 입력창 위에 보여 주고, LLM 이 "[N단계 완료]" 라고 적으면 체크한다.
 *    진행하던 계획을 계획 모드에서 다듬어 다시 승인하면 그 목록에 이어 붙인다 (끝난 단계는 끝남 그대로). 모두 끝난 뒤에는 다음 요청을 보낼 때 닫힌다
 *  /todo [이어서|완료|폐기 N|open] 작업판 (2026-11-02 할 일 목록, 2026-11-04 모든 작업): LLM 이 todo 도구로 만든 목록(단계·하위 단계, 하는 중·끝남)이나
 *                   승인한 계획의 단계가 작업 하나(#N). 모든 프로젝트의 작업을 작업판(~/.pi/agent/todo/board.html)에 진행·완료 탭으로 남기고,
 *                   다른 작업으로 바꾸면 하던 작업은 쉬는 중으로 남는다. 입력창 위에는 지금 작업만. 시작·끝 시각과 진행률은 이 확장이 적는다.
 *                   localhost 서버 없이 파일만: 브라우저가 3초마다 옆의 .data.js 를 다시 읽는다 (file:// 에서도 <script> 는 읽힘)
 *  - guard.ts 와 함께: 계획·확인 모드에서는 guard 가 직접 묻지 않고 이유만 넘겨(event.guardReason) 여기서 한 번에 막거나 묻는다
 *  - 지금 모드는 상태 줄에 보인다 (자동이면 표시 없음)
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPlanDoc, projectRel } from "./lib/paths.ts";
import { NB_PY, nbUpload, notebookHome, notebookMode, onNotebook, readTarget, removeTarget, runHere, writeTarget, SESSION, shq, shown, target, transformInput, userAsk, workDir, type WorkDir } from "./lib/relay.ts";
import { base, parseShell, strip } from "./lib/shell.ts";
import { detourReminderEnabled, DetourTracker } from "./lib/detour.ts";
import { cleanRequestTitle, refineTitles, sanitizeTodoItem } from "./lib/todo-title.ts";
export { detourReminderEnabled, isToolResultError, extractFirstErrorLine, extractFirstRequestLine, getStepInfo, formatDetourReminder, DetourTracker } from "./lib/detour.ts";

export type Mode = "plan" | "ask" | "auto";
const NAMES: Record<string, Mode> = { plan: "plan", 계획: "plan", ask: "ask", 확인: "ask", auto: "auto", 자동: "auto" };
const LABEL: Record<Mode, string> = { plan: "계획", ask: "확인", auto: "자동" };
(globalThis as any).__piMode ||= "auto"; // guard.ts 가 읽음 (guard 가 먼저 불러와지므로 처음부터 둠)

// ── 읽기 전용 명령 판단 ──────────────────────────────────────────────

/** 읽기만 하는 명령 (출력 리다이렉트 > 가 없을 때). for·fi·done 같은 셸 문법 낱말 포함 */
const READ = new Set(
	("ls dir tree pwd cd pushd popd sort cat zcat bzcat xzcat head tail grep egrep fgrep rg ag ack wc du df stat file which whereis where " +
		"type realpath readlink basename dirname diff cmp comm cut tr nl column jq yq echo printf true false test [ [[ : seq expr sleep " +
		"date cal id whoami groups uname ps pgrep free uptime nproc lscpu lsblk md5sum sha1sum sha256sum sha512sum cksum od hexdump " +
		"strings findstr printenv locale tasklist systeminfo ver set shopt read exit for in case esac fi done sed awk gawk find fd uniq xxd hostname " +
		"tar unzip zipinfo").split(" "),
);
/** 이름은 읽기용이지만 쓰거나 다른 명령을 실행하는 옵션이 있는 것: 그 옵션이 있으면 읽기 전용이 아님.
 *  짧은 옵션은 붙여 쓸 수 있으므로(sort -uo 파일, fd -Hx rm) 값을 받지 않는 옵션 글자 뒤에 와도 찾는다. 긴 이름은 앞부분만 써도 됨(--o) */
const WRITE_FLAG: Record<string, RegExp> = {
	sort: /^-[bcCdfghiMmnRrsuVz]*o|^--(o|co)/, // -o 파일, --output, --compress-program(다른 프로그램 실행)
	date: /^-[uR]*s|^--s/,
	yq: /^-[CMNPenr0vVhyYcjaS]*[is]|^--(inplace|in-place|split-exp)/, // -i 파일 고치기, -s(--split-exp) 파일로 나눠 쓰기
	tree: /^-[a-zA-Z]*o/, // tree 는 값을 다음 낱말에서 받으므로 -ao 파일 도 -o
	rg: /^--pre/,
	fd: /^-[HIusigFalLp01qhV]*[xX]|^--exec/,
};
/** 버전만 볼 때 (--version 등) 읽기 전용인 명령 */
const VERSION_ONLY = new Set(
	"python python3 py node java javac go gcc g++ cc make cmake rustc cargo deno bun perl ruby php dotnet mvn gradle tsc uv poetry kubectl helm docker conda pip pip3 npm git".split(" "),
);
/** 낱말 version 은 진짜 하위 명령일 때만 (make version·python version 은 그 이름의 대상·파일을 실행. kubectl·helm·docker·git 은 SPECIAL 에서) */
const isVersion = (name: string, args: string[]) =>
	args.length === 1 && (/^(--?version|-V|-VV)$/.test(args[0]) || (args[0] === "version" && (name === "go" || name === "cargo")));
const GIT_READ = new Set(
	("status log diff show blame annotate grep ls-files ls-tree ls-remote rev-parse rev-list describe shortlog cat-file name-rev merge-base " +
		"cherry count-objects whatchanged show-ref for-each-ref diff-tree diff-index diff-files help version check-ignore check-attr var").split(" "),
);

/** 옵션을 건너뛰고 첫 하위 명령 (git -C dir status -> status). withValue: 값을 따로 받는 옵션 */
function sub(args: string[], withValue: Set<string>): { name: string; rest: string[] } {
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (!a.startsWith("-") || a === "-") return { name: a, rest: args.slice(k + 1) };
		if (!a.includes("=") && withValue.has(a)) k++;
	}
	return { name: "", rest: [] };
}

function gitRead(args: string[]): boolean {
	const { name, rest } = sub(args, new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]));
	// 하위 명령 앞의 -c 설정·--config-env 는 diff.external·core.pager 처럼 다른 프로그램을 실행하게 할 수 있음 (보기만 바꾸는 설정만 허용)
	const globals = name ? args.slice(0, args.length - rest.length - 1) : args;
	if (globals.some((a, k) => a.startsWith("--config-env") || (a === "-c" && !/^(core\.quotepath|color\.[\w.-]+)(=|$)/i.test(globals[k + 1] || "")))) return false;
	if (!name) return args.some((a) => a === "--version" || a === "--help");
	if (rest.some((a) => /^--output(=|$)|^--ext-diff$|^-O|^--open-files-in-pager/.test(a))) return false; // 파일로 쓰기, 다른 프로그램 실행
	if (GIT_READ.has(name)) return true;
	const flags = rest.filter((a) => a.startsWith("-"));
	const pos = rest.filter((a) => !a.startsWith("-"));
	switch (name) {
		case "branch":
			return !flags.some((a) => /^-[a-zA-Z]*[dDmMcCfu]|^--(delete|move|copy|force|set-upstream|unset-upstream|edit-description|track|no-track|create-reflog)/.test(a))
				&& (pos.length === 0 || flags.some((a) => /^(-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/.test(a)));
		case "tag":
			return !flags.some((a) => /^-[a-zA-Z]*[dasfmFu]|^--(delete|annotate|sign|force|message|file|local-user)/.test(a))
				&& (pos.length === 0 || flags.some((a) => /^(-l|--list)$/.test(a)));
		case "stash":
			return pos[0] === "list" || pos[0] === "show";
		case "remote":
			return pos.length === 0 || pos[0] === "show" || pos[0] === "get-url";
		case "config":
			if (flags.some((a) => /^(--unset|--unset-all|--add|--replace-all|--rename-section|--remove-section|--edit|-e)$/.test(a))) return false;
			return pos[0] === "get" || pos[0] === "list" || flags.some((a) => /^(--get|--get-all|--get-regexp|--get-urlmatch|-l|--list)$/.test(a)) || pos.length === 1;
		case "reflog":
			return pos.length === 0 || pos[0] === "show";
		case "worktree":
			return pos[0] === "list";
		case "submodule":
			return pos.length === 0 || pos[0] === "status";
		case "notes":
			return pos.length === 0 || pos[0] === "list" || pos[0] === "show";
		case "symbolic-ref":
			return pos.length <= 1 && !flags.some((a) => /^(-d|--delete)$/.test(a));
	}
	return false;
}

/** 이름 다음 낱말(하위 명령)이 목록에 있으면 읽기 전용 */
const subIn = (list: string, withValue: string[] = []) => {
	const ok = new Set(list.split("|"));
	const wv = new Set(withValue);
	return (args: string[]) => {
		const { name, rest } = sub(args, wv);
		return !!name && (ok.has(name) || ok.has(`${name} ${rest[0] || ""}`) || ok.has(`${name} ${sub(rest, wv).name}`));
	};
};
const helmRead = subIn("list|ls|status|get|history|show|search|version|env|template|lint", ["-n", "--namespace", "--kube-context", "--kubeconfig"]);
const SPECIAL: Record<string, (args: string[]) => boolean> = {
	git: gitRead,
	pip: subIn("list|show|freeze|check|index|inspect"),
	pip3: subIn("list|show|freeze|check|index|inspect"),
	conda: subIn("list|info|search|env list|config --show", ["-n", "--name", "-p", "--prefix"]),
	npm: subIn("ls|list|la|ll|view|info|show|outdated|root|prefix|explain|why|help|config get|config list"),
	kubectl: subIn(
		"get|describe|logs|top|version|explain|api-resources|api-versions|cluster-info|events|diff|auth can-i|auth whoami|" +
			"config view|config get-contexts|config current-context|config get-clusters|config get-users",
		["-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-s", "--server", "-l", "--selector", "-o", "--output", "-c", "--container"],
	),
	// helm template --output-dir 는 파일로 쓰고, --post-renderer 는 다른 프로그램 실행, --dependency-update 는 차트 폴더에 받아 씀
	helm: (a) => helmRead(a) && !a.some((x) => /^--(output-dir|post-renderer|dependency-update)(=|$)/.test(x)),
	docker: subIn(
		"ps|images|logs|inspect|version|info|top|port|history|diff|image ls|image list|image inspect|container ls|container list|" +
			"container inspect|container logs|network ls|volume ls|system df|compose ps|compose logs|compose config",
		["-H", "--host", "--context", "--config", "-f", "--file", "-p", "--project-name"],
	),
	jupyter: (a) => /^(--version|--paths|--runtime-dir|--data-dir|--config-dir)$/.test(a[0] || "") || a[1] === "list",
	"nvidia-smi": (a) =>
		!a.some((x) => /^-(pm|e|p|c|r|ac|rac|acp|pl|am|caa|lgc|rgc|lmc|rmc|mig|cgi|dgi|cci|dci)$|^--(persistence-mode|ecc-config|reset-ecc|compute-mode|gpu-reset|applications-clocks|reset-applications-clocks|power-limit|lock-|reset-)/.test(x)),
};
const PY = new Set(["python", "python3", "py"]);
/** tar 의 긴 옵션 중 다른 프로그램을 실행하거나 파일로 쓰는 것 */
const TAR_RUN = ["use-compress-program", "checkpoint-action", "info-script", "new-volume-script", "to-command", "rsh-command", "rmt-command", "index-file", "volno-file"];

/** sed 스크립트가 보기만 하는지 (GNU sed 4.9 와 같은 방식으로 읽음). 명령마다 [주소[,주소]][!] 다음에
 *  p P l = d D q Q n N g G h H x z F, s/../../(플래그는 g p i I m M 숫자만), y/../../, { }, 이름표(: b t T), # 주석만.
 *  w·W(파일로 쓰기), e·s///e(명령 실행), s///w, 그 밖의 명령(r a i c 등)이나 sed 와 다르게 읽을 수 있는 글은 아님
 *  (sed 는 문법 오류가 나도 그 앞의 w 파일은 이미 만들므로, 끝까지 sed 와 같게 읽은 것만 허용) */
export function sedScriptReadOnly(src: string): boolean {
	let i = 0;
	let depth = 0;
	const at = (re: RegExp) => i < src.length && re.test(src[i]);
	const blank = () => {
		while (at(/[ \t]/)) i++;
	};
	const num = () => {
		const s = i;
		while (at(/[0-9]/)) i++;
		return i > s;
	};
	/** 구분자 d 까지 (\ 는 다음 글자와 함께 건너뜀. 줄바꿈이 그대로 나오면 sed 도 오류) */
	const upTo = (d: string) => {
		for (; i < src.length && src[i] !== "\n"; i++) {
			if (src[i] === "\\") i++;
			else if (src[i] === d) {
				i++;
				return true;
			}
		}
		return false;
	};
	/** 주소: 줄 번호(1~2 포함), $, /정규식/ 또는 \c정규식c (뒤에 I·M). 둘째 주소는 +N·~N 도. 주소가 없으면 null, 틀리면 false */
	const addr = (second: boolean): boolean | null => {
		const c = src[i];
		if (c === "$") {
			i++;
			return true;
		}
		if (at(/[0-9]/)) {
			num();
			blank();
			if (src[i] !== "~") return true;
			i++;
			blank();
			return num();
		}
		if (second && (c === "+" || c === "~")) {
			i++;
			blank();
			return num();
		}
		if (c === "/" || c === "\\") {
			i++;
			const d = c === "/" ? "/" : src[i++];
			if (!d || d === "\n" || d === "\\" || !upTo(d)) return false;
			for (blank(); src[i] === "I" || src[i] === "M"; blank()) i++;
			return true;
		}
		return null;
	};
	while (i < src.length) {
		if (at(/[ \t\n\r\f\v;]/)) {
			i++;
			continue;
		}
		if (src[i] === "#") {
			while (i < src.length && src[i] !== "\n") i++;
			continue;
		}
		const a = addr(false);
		if (a === false) return false;
		if (a) {
			blank();
			if (src[i] === ",") {
				i++;
				blank();
				if (!addr(true)) return false;
			}
			blank();
		}
		if (src[i] === "!") {
			i++;
			blank();
		}
		const c = i < src.length ? src[i++] : "";
		if (!c) return false;
		if (c === "{") {
			depth++;
			continue;
		}
		if (c === "}") {
			if (a || !depth) return false;
			depth--;
		} else if (c === "s" || c === "y") {
			const d = i < src.length ? src[i++] : "\n";
			if (d === "\n" || d === "\\" || !upTo(d) || !upTo(d)) return false;
			if (c === "s") while (at(/[gpiImM0-9 \t]/)) i++; // e(명령 실행)·w(파일로 쓰기) 플래그는 안 됨
		} else if (":btT".includes(c)) {
			// 이름표: sed 는 빈칸·; (4.9 는 } 에서도) 에서 끊음. 그 사이에 다르게 읽을 수 있는 글자가 있으면 아님
			blank();
			const s = i;
			while (i < src.length && !/[\s;]/.test(src[i])) i++;
			if (!/^[\w.-]*$/.test(src.slice(s, i)) || (c === ":" && (a || i === s))) return false;
		} else if ("qQl".includes(c)) {
			blank();
			num(); // q5 (끝내는 코드), l 40 (줄 길이)
		} else if (!"=dDFgGhHnNpPxz".includes(c)) return false;
		blank();
		if (i < src.length && !";\n}#".includes(src[i])) return false; // 명령 끝
	}
	return depth === 0;
}

const SED_LONG = new Set(["--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data", "--zero-terminated", "--posix", "--debug", "--sandbox", "--follow-symlinks", "--binary", "--help", "--version"]);
/** sed: 아는 옵션만 (-i·--in-place 파일 고치기, -f 스크립트 파일, 줄인 이름 --i 등은 아님. 스크립트 뒤에 온 옵션도 봄)
 *  스크립트는 -e·--expression 들, 없으면 첫 낱말 (-e 마다 따로 읽지만 이어 붙여 봐도 같은 결과) */
function sedReadOnly(args: string[]): boolean {
	const scripts: string[] = [];
	const rest: string[] = [];
	let e = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a === "--") {
			rest.push(...args.slice(k + 1));
			break;
		}
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = eq < 0 ? a : a.slice(0, eq);
			if (name === "--expression" || name === "--line-length") {
				const v = eq < 0 ? (args[++k] ?? "") : a.slice(eq + 1);
				if (name === "--expression") {
					scripts.push(v);
					e = true;
				}
			} else if (eq >= 0 || !SED_LONG.has(name)) return false;
			continue;
		}
		if (a.length > 1 && a.startsWith("-")) {
			for (let j = 1; j < a.length; j++) {
				if (a[j] === "e" || a[j] === "l") {
					const v = j + 1 < a.length ? a.slice(j + 1) : (args[++k] ?? "");
					if (a[j] === "e") {
						scripts.push(v);
						e = true;
					}
					break;
				}
				if (!"nrEsuzb".includes(a[j])) return false; // -i 파일 고치기, -f 스크립트 파일, 모르는 옵션
			}
			continue;
		}
		rest.push(a);
	}
	if (!e && rest.length) scripts.push(rest[0]);
	return sedScriptReadOnly(scripts.join("\n"));
}

/** 셸 명령이 읽기만 하는지. 읽기만 하면 null, 아니면 문제가 된 부분 (계획 모드·확인 모드에서 씀) */
export function readOnlyProblem(command: string): string | null {
	const p = parseShell(String(command || ""));
	for (const inner of p.nested) {
		const r = readOnlyProblem(inner);
		if (r) return r;
	}
	for (const pipe of p.pipelines) {
		for (const s of pipe) {
			const out = s.redirects.filter((r) => !/^\/dev\/(null|stdout|stderr|tty)$/.test(r));
			if (out.length) return `파일로 출력 (> ${out[0]})`;
			const r = wordsProblem(s.words);
			if (r) return r;
		}
	}
	return null;
}

function wordsProblem(words: string[]): string | null {
	if (words[0] === "command" && /^-[vV]$/.test(words[1] || "")) return null; // command -v 이름
	const { rest, sudo } = strip(words);
	if (sudo) return "sudo";
	if (!rest.length) return null; // 변수 대입만
	const name = base(rest[0]);
	const args = rest.slice(1);
	const pos = args.filter((a) => !a.startsWith("-") && !a.startsWith("/dev/")); // 2>/dev/null 의 대상도 낱말로 들어옴
	const what = rest.join(" ").slice(0, 80);
	if (isVersion(name, args) && (VERSION_ONLY.has(name) || PY.has(name))) return null;
	if (PY.has(name) && args[0] === "-m" && /^pip3?$/.test(args[1] || "")) return SPECIAL.pip(args.slice(2)) ? null : what;
	const special = SPECIAL[name];
	if (special) return special(args) ? null : what;
	if (!READ.has(name)) return what;
	if (WRITE_FLAG[name] && args.some((a) => WRITE_FLAG[name].test(a))) return what;
	switch (name) {
		case "sed":
			if (!sedReadOnly(args)) return what;
			break;
		case "awk":
		case "gawk": {
			// 옵션은 -F 구분자·-v 변수만 (-f 프로그램 파일, -i·-l 불러오기, -o·-p·-d 파일로 쓰기 등은 아님)
			for (let k = 0; k < args.length && args[k].startsWith("-") && args[k] !== "-" && args[k] !== "--"; k++) {
				if (!/^(-[Fv]|--version$)/.test(args[k])) return what;
				if (args[k].length === 2) k++; // 값을 다음 낱말로 받음
			}
			// 프로그램: system(), print > 파일, "명령" | getline, print | "명령", @include·@load (gawk 의 inplace 등)
			if (args.some((a) => /system\s*\(|(?<!\|)\|(?!\|)\s*["\w$]|\|&|(print|printf)\b[^;}]*>|@(include|load)\b/.test(a))) return what;
			break;
		}
		case "find": {
			for (let k = 0; k < args.length; k++) {
				const a = args[k];
				if (/^-(delete|fprint0?|fprintf|fls)$/.test(a)) return what;
				if (/^-(exec|execdir|ok|okdir)$/.test(a)) {
					const cmd: string[] = [];
					for (k++; k < args.length && args[k] !== ";" && args[k] !== "+"; k++) cmd.push(args[k]);
					const r = cmd.length ? wordsProblem(cmd.filter((w) => w !== "{}")) : what;
					if (r) return r;
				}
			}
			break;
		}
		case "uniq":
		case "xxd":
			if (pos.length > 1) return what; // 두 번째 이름은 출력 파일
			break;
		case "hostname":
			if (pos.length) return what;
			break;
		case "tar": {
			const mode = args.find((a) => /^-?[a-zA-Z]+$/.test(a)) || "";
			if (!(/t/.test(mode) || args.includes("--list")) || /[xcruA]/.test(mode.replace(/^-/, "")) || args.some((a) => /^--(extract|get|create|append|update|delete)/.test(a))) return what;
			// 다른 프로그램 실행·파일 쓰기: -I(압축 프로그램)·-F(스크립트) 와 TAR_RUN (긴 이름은 앞부분만 써도 됨: --use=x)
			if (args.some((a, k) => (/^-[a-zA-Z]/.test(a) || (k === 0 && /^[a-zA-Z]+$/.test(a))) && /[IF]/.test(a))) return what;
			if (args.some((a) => a.startsWith("--") && a.length > 2 && TAR_RUN.some((o) => o.startsWith(a.slice(2).split("=")[0])))) return what;
			break;
		}
		case "unzip":
			if (!args.some((a) => /^-[lvZt]/.test(a))) return what;
			break;
	}
	return null;
}

// ── 확인 모드의 미리 보기 ──────────────────────────────────────────────

const lines = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));
const cut = (s: string, n = 160) => (s.length > n ? s.slice(0, n) + "…" : s);

/** 앞뒤 같은 줄을 빼고 바뀐 부분만 (- 지운 줄, + 넣은 줄) */
export function lineDiff(before: string, after: string, max = 15): string {
	const a = lines(before);
	const b = lines(after);
	let p = 0;
	while (p < a.length && p < b.length && a[p] === b[p]) p++;
	let s = 0;
	while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
	const del = a.slice(p, a.length - s);
	const add = b.slice(p, b.length - s);
	if (!del.length && !add.length) return "(내용 같음)";
	const show = (xs: string[], mark: string) => [
		...xs.slice(0, max).map((x) => `${mark} ${cut(x)}`),
		...(xs.length > max ? [`${mark} (… ${xs.length - max}줄 더)`] : []),
	];
	return [`(${p + 1}번째 줄부터)`, ...show(del, "-"), ...show(add, "+")].join("\n");
}

async function preview(tool: string, input: any): Promise<{ title: string; body: string }> {
	if (tool === "bash") return { title: "명령 실행", body: cut(String(input.command || ""), 1500) };
	const t = target(String(input.path || ""));
	const name = shown(t);
	let old: string | null = null;
	try {
		const b = await readTarget(t);
		old = b === null ? null : b.toString("utf8");
	} catch {}
	if (tool === "write") {
		const neu = String(input.content ?? "");
		if (old === null) {
			const ls = lines(neu);
			return { title: `새 파일: ${name}`, body: [...ls.slice(0, 15).map((x) => `+ ${cut(x)}`), ...(ls.length > 15 ? [`+ (… ${ls.length - 15}줄 더)`] : []), `(모두 ${ls.length}줄)`].join("\n") };
		}
		return { title: `파일 덮어쓰기: ${name}`, body: lineDiff(old, neu) };
	}
	const edits: any[] = Array.isArray(input.edits) ? input.edits : input.oldText !== undefined ? [{ oldText: input.oldText, newText: input.newText }] : [];
	const parts = edits.slice(0, 4).map((e) => lineDiff(String(e.oldText ?? ""), String(e.newText ?? ""), 8).replace(/^\(\d+번째 줄부터\)\n/, ""));
	return { title: `파일 고치기: ${name}`, body: parts.join("\n  ⋯\n") + (edits.length > 4 ? `\n(외 ${edits.length - 4}곳)` : "") };
}

// ── 계획과 진행 목록 ──────────────────────────────────────────────

// 2026-10 시험: 계획서는 쓸 수 있다고 끝에만 적었더니 '승인해 주시면 먼저 계획서를 작성하겠습니다' 로 계획서 쓰기를 단계에 넣음 -> 앞에 분명히
export const planNote = (dir: string, detail = userConfig().plan_detail) =>
	"[계획 모드] 지금은 계획만 세웁니다. 코드·설정 파일을 바꾸는 도구와 명령은 막혀 있습니다 (read 와 읽기 전용 명령만). " +
	`단, 계획서는 지금 쓸 수 있습니다: ${detail === "handoff" ? "계획서를 늘 남기세요. 요청이 없어도" : "계획서를 남겨 달라는 요청이면"} 승인을 기다리지 말고 지금 write 로 ${dir}/<이름>.md ` +
	"(또는 이름에 '계획'·plan 이 든 .md)에 쓰세요. 계획서 쓰기를 계획의 단계로 넣지는 마세요. " +
	"필요하면 read 와 읽기 전용 명령(ls, grep, git diff 등)으로 살펴본 뒤 번호를 붙인 단계로 계획을 적어 주세요 " +
	"(단계마다 할 일과 바꿀 파일. 하위 작업은 그 단계 아래에 들여 쓴 목록으로 적으면 할 일 목록의 하위 단계가 됩니다). " +
	"정해야 할 점이 있으면 계획 끝에 질문으로 적어 주세요. 사용자가 승인하면 그때 진행합니다." +
	(detail === "handoff" ? "\n이 계획은 다른(작은) 모델이 계획서만 보고 단계별로 실행합니다. 모호한 말 없이, 단계마다 아래를 들여 쓴 목록으로 적으세요: " +
		"바꿀 파일·함수: 대상 / 방법: 순서, 핵심 코드 꼴 / 확인: 실행할 명령과 기대 결과 / 끝 조건: 완료 기준 / 하지 말 것: 제한 (해당 없으면 뺌). " +
		"각 항목은 별도의 '- 항목: 내용' 줄로 적으세요. 확인·끝 조건은 작업판의 하위 단계로 남습니다. " +
		`계획서는 늘 ${dir}/<이름>.md에 남기세요.` : "");
/** 설정이 다른 pi에서도 작업판의 하위 단계로 확인 의무를 전달한다. */
export function detailCheck(items: TodoLine[], range?: { from: number; to: number }): string {
	let n = 0;
	const steps = new Set<number>();
	for (const it of items) {
		if (it.level === 0) n++;
		else if (/^(확인|끝\s*조건)\s*[:：]/.test(it.text) && (!range || (n >= range.from && n <= range.to))) steps.add(n);
	}
	return steps.size ? `\n${[...steps].join(", ")}단계: 확인 명령을 돌리고 끝 조건을 확인한 뒤에만 [N단계 완료]를 적으세요 (N은 해당 단계 번호).` : "";
}
/** 계획대로 진행해 달라는 요청. plan·how: 계획 글을 함께 보냄 (edit 사용자가 고친 계획, fresh 새 대화로 넘긴 계획) */
export const proceedText = (n: number, mode: Mode, doc = "", done: number[] = [], plan = "", how: "" | "edit" | "fresh" = "", items: TodoLine[] = []) =>
	`${how === "edit" ? "사용자가 고친 아래 계획" : how === "fresh" ? "아래 계획(앞 대화에서 승인한 것을 새 대화로 넘김)" : "위 계획"}` +
	`${doc ? `(계획서 ${doc})` : ""}대로 진행해 주세요. 계획 모드는 끝났고 이제 파일을 바꾸고 명령을 실행할 수 있습니다` +
	`${mode === "ask" ? " (바꾸기 전에 사용자가 하나씩 확인합니다)" : ""}. ` +
	`${how === "fresh" ? "앞 대화의 내용은 이 대화에 없으니 필요한 파일은 다시 읽고 시작하세요. " : ""}` +
	`${done.length ? `이미 끝난 단계(${done.join(", ")}단계)는 다시 하지 말고 남은 단계를 이어서 해 주세요. ` : ""}` +
	`단계 하나를 마칠 때마다 답에 "[N단계 완료]" 라고 적어 주세요 (N 은 단계 번호, 모두 ${n}단계). ` +
	`할 일 목록은 pi 가 이 계획의 단계로 이미 만들었습니다 (todo 로 진행을 고칠 때는 같은 ${n}개 단계를 같은 차례로).` +
	detailCheck(items.length ? items : planSteps(plan).flatMap((text, i) => [{text, level: 0, status: "todo" as const}, ...(planKids(plan, planSteps(plan))[i] || [])])) +
	(plan ? `\n\n계획:\n${plan}` : "");
// 계획을 승인하는 창의 고르기 (2026-11-05)
export const PLAN_EDIT = "계획 고쳐서 진행 (편집기에서 고친 뒤 자동으로)";
export const PLAN_FRESH = "새 대화로 진행 (계획만 넘김, 자동으로)";
/** 계획 단계와 하위 작업 -> 계획 글 (1. 단계 / 들여 쓴 - 하위 작업. 끝난 것은 (끝남)). 편집기에 넣고, 고친 계획·새 대화로 보냄 */
export function planOutline(steps: string[], kids: TodoLine[][] = []): string {
	return steps
		.map((s, i) => [`${i + 1}. ${s}`, ...(kids[i] || []).map((k) => `${"   ".repeat(k.level)}- ${k.text}${k.status === "done" && !s.endsWith(DONE_TAIL) ? DONE_TAIL : ""}`)].join("\n"))
		.join("\n");
}
/** 계획 모드 안내 뒤에 붙이는 지금 목록 (끝나지 않은 목록이 있을 때). 2026-11-04 사용자: 8단계 계획을 진행하다 계획 모드에서 다듬었더니
 *  목록이 3단계로 줄어듦 (답에 바뀐 점이나 앞 단계만 번호로 적으면 그것이 새 계획이 됨) -> 고친 계획 전체를 번호로 다시 적게 */
/** 지금 목록을 계획 글로 (맨 위 단계 20개, 하위 단계는 들여 쓴 목록으로. 모두 40줄까지) */
function planLines(s: TodoState): string[] {
	const out: string[] = [];
	let n = 0;
	for (const it of s.items) {
		const mark = it.status === "done" ? DONE_TAIL : "";
		if (it.level === 0) {
			if (++n > 20) break;
			out.push(`${n}. ${cut(it.text, 70)}${mark}`);
		} else if (out.length < 40) out.push(`${"   ".repeat(it.level)}- ${cut(it.text, 70)}${mark}`);
	}
	return out;
}
export function planNow(s: TodoState | null): string {
	if (!s?.items.length || todoSummary(s).all) return "";
	const tops = s.items.filter((it) => it.level === 0).slice(0, 20);
	const done = tops.filter((it) => it.status === "done").length;
	const what = s.source === "plan" ? "계획" : "할 일 목록";
	return (
		`\n\n[지금 진행 중인 ${what}: ${tops.length}단계 중 ${done}단계 끝남]\n` +
		planLines(s).join("\n") +
		`\n이 ${what}을 고치거나 보태는 요청이면 고친 계획 전체를 1단계부터 번호를 붙여 다시 적어 주세요. ` +
		"바뀌지 않은 단계도 빼거나 '그대로' 로 줄이지 말고 같은 글로 적고, 끝난 단계는 끝에 (끝남) 을 붙입니다. 바뀐 점은 번호 없이 따로 적어 주세요. " +
		`다른 작업의 계획이면 이 ${what}은 신경 쓰지 않아도 됩니다.`
	);
}
const CHOICES: [string, Mode | null][] = [
	["진행 (자동: 묻지 않고 실행)", "auto"],
	["진행 (확인: 바꿀 때마다 확인)", "ask"],
	["계획 더 다듬기 (계획 모드 유지)", null],
];

type Item = { indent: number; n: number; text: string };
// 다듬은 계획에서 끝난 단계: '(끝남)'·'(완료)'·✅ 같은 표시 -> 단계 글 끝의 DONE_TAIL 하나로 (70자로 자르기 전에 봄)
const DONE_TAIL = " (끝남)";
const DONE_END_RE = /(?:\s*[(（[]\s*(?:이미\s*)?(?:끝남|끝났음|끝|완료|완료됨|done)\s*[)）\]]|\s*[✅✔✓☑])\s*$/i;
const DONE_START_RE = /^[✅✔✓☑]\s*/;
const DOING_END_RE = /\s*[(（[]\s*(?:하던|하는|진행)\s*중\s*[)）\]]\s*$/;
/** 글에 적은 진행 표시를 뗀 글 (2026-11-06 사용자: 모델이 '- [ ] 커밋 (끝남)' 으로 보내 글만 바뀌고 체크는 안 됨) */
const stripMarks = (t: string) => t.replace(DONE_END_RE, "").replace(DOING_END_RE, "").replace(DONE_START_RE, "").trim();
/** 한 깊이의 번호 목록에서 1부터 이어지는 단계 */
function stepRun(items: Item[]): string[] {
	const steps: string[] = [];
	for (const f of items) {
		if (f.n !== steps.length + 1) {
			if (steps.length >= 2) break; // 뒤에 다시 1. 로 시작하는 목록(질문 등)은 계획이 아님
			if (f.n === 1) steps.length = 0;
			else continue;
		}
		let t = f.text.replace(/\*\*/g, "").replace(/[:：]\s*$/, "").trim();
		// '1. [x] 가': /todo 이어서 글의 모양을 따라 쓴 계획
		const box = t.match(/^\[([^\]]?)\][ \t]*/);
		if (box) t = t.slice(box[0].length);
		const done = (!!box && TODO_MARKS[box[1]] === "done") || DONE_END_RE.test(t) || DONE_START_RE.test(t);
		if (done) t = t.replace(DONE_END_RE, "").replace(DONE_START_RE, "").replace(/[:：]\s*$/, "").trim();
		steps.push(cut(t, 70) + (done ? DONE_TAIL : ""));
	}
	return steps;
}
/** 답에서 계획 단계 (1. 2. 3. 또는 1단계: 2단계: ... 처음부터 이어지는 번호만, 가장 바깥 목록).
 *  '1. 확인한 것: 2. 계획:' 처럼 번호 붙인 절 안에 계획이 있으면 그 절 안의 목록 (2026-10 시험: 2단계로 잘못 셈) */
const numbered = (text: string): Item[] =>
	[...String(text || "").matchAll(/^([ \t]*)(?:#{1,4}[ \t]*)?(?:\*\*)?(\d{1,2})(?:[.)]|[ \t]*단계[ \t]*[:.)]?)(?:\*\*)?[ \t]+(.+)$/gm)].map((m) => ({
		indent: m[1].replace(/\t/g, "    ").length,
		n: Number(m[2]),
		text: m[3],
	}));
/** 다듬은 계획: 답의 번호 목록 가운데 진행하던 목록(prev)과 글이 같은 단계가 가장 많은 것. planSteps 가 고른 것보다 많을 때만 (아니면 null).
 *  2026-11-04: '바뀐 점: 1. 2. 3.' 다음에 전체 계획을 다시 적으면 planSteps 는 앞의 3개를 계획으로 봄 */
/** 단계 가운데 진행하던 목록의 맨 위 단계와 글이 같은 것의 수 ((끝남) 표시는 빼고 봄) */
export function replanScore(steps: string[], prev: TodoState | null): number {
	const olds = new Set((prev?.items || []).filter((it) => it.level === 0).map((it) => textKey(it.text)));
	return steps.filter((s) => olds.has(textKey(s))).length;
}
export function replanSteps(text: string, prev: TodoState | null, picked: string[]): string[] | null {
	if (!prev?.items.length) return null;
	const score = (steps: string[]) => replanScore(steps, prev);
	const found = numbered(text);
	let best: string[] | null = null;
	let top = score(picked);
	for (const indent of new Set(found.map((f) => f.indent))) {
		const same = found.filter((f) => f.indent === indent);
		same.forEach((f, i) => {
			if (f.n !== 1) return;
			const run = stepRun(same.slice(i));
			const s = score(run);
			if (run.length >= 2 && (s > top || (best && s === top && run.length > best.length))) [best, top] = [run, s];
		});
	}
	return best;
}
/** 계획 단계 아래의 하위 작업 -> 단계마다 하위 단계 (level 1~3). 2026-11-05 사용자: 하위 작업까지 세운 계획인데 할 일 목록에는 맨 위 5단계만.
 *  단계 줄보다 들여 쓴 목록(- · 1. · 가.), 'N.1' 번호, 제목(#)으로 쓴 단계 아래의 목록. '바꿀 파일:' 같은 적어 둔 줄은 뺌, '할 일:' 은 떼고 씀.
 *  steps 는 같은 글에서 planSteps·replanSteps 로 고른 것 (차례대로 그 줄을 찾음. 못 찾으면 하위 작업 없이) */
export function planKids(text: string, steps: string[]): TodoLine[][] {
	const none = steps.map(() => [] as TodoLine[]);
	const lines = String(text || "").replace(/\r/g, "").split("\n");
	const stepRe = /^([ \t]*)(#{1,4}[ \t]*)?(?:\*\*)?(\d{1,2})(?:[.)]|[ \t]*단계[ \t]*[:.)]?)(?:\*\*)?[ \t]+(.+)$/;
	const itemRe = /^([ \t]*)(?:[-*+•]|(\d{1,2}(?:\.\d{1,2})+)[.)]?|\d{1,2}[.)]|[a-zA-Z가-힣][.)])[ \t]+(?:\[([^\]]?)\][ \t]*)?(.*\S)/;
	const width = (s: string) => s.replace(/\t/g, "    ").length;
	const at: { line: number; indent: number; head: boolean; n: number }[] = [];
	for (const s of steps) {
		const from = at.length ? at[at.length - 1].line + 1 : 0;
		let hit = -1;
		for (let i = from; i < lines.length && hit < 0; i++) {
			const m = lines[i].match(stepRe);
			if (m && stepRun([{ indent: 0, n: 1, text: m[4] }])[0] === s) {
				hit = i;
				at.push({ line: i, indent: width(m[1]), head: !!m[2], n: Number(m[3]) });
			}
		}
		if (hit < 0) return none;
	}
	let total = steps.length;
	return at.map((st, k) => {
		const end = k + 1 < at.length ? at[k + 1].line : lines.length;
		const kids: TodoLine[] = [];
		const widths: number[] = [];
		for (let i = st.line + 1; i < end && kids.length < 20 && total < TODO_MAX; i++) {
			const ln = lines[i];
			if (!ln.trim()) continue;
			if (/^[ \t]*#/.test(ln)) break; // 다른 제목 (질문 등)
			const m = ln.match(itemRe);
			if (!m) {
				// 단계와 같은 깊이의 글 줄 ('질문:' 같은 다른 절)이면 이 단계의 하위 작업은 끝
				if (width(ln.match(/^[ \t]*/)![0]) <= st.indent && !st.head) break;
				continue;
			}
			const w = width(m[1]);
			const dotted = m[2];
			if (!(w > st.indent || (dotted && dotted.startsWith(`${st.n}.`)) || st.head)) break;
			let t = m[4].replace(/\*\*/g, "").replace(/[:：]\s*$/, "").trim();
			if (/^(?:(?:바꿀|변경|수정|대상|관련|고칠)\s*)?파일\s*[:：]|^files?\s*[:：]/i.test(t)) continue;
			t = t.replace(/^할\s*일\s*[:：]\s*/, "");
			const done = m[3] === "x" || m[3] === "X" || DONE_END_RE.test(t) || DONE_START_RE.test(t);
			if (done) t = t.replace(DONE_END_RE, "").replace(DONE_START_RE, "").trim();
			if (!t) continue;
			while (widths.length && w < widths[widths.length - 1]) widths.pop();
			if (!widths.length || w > widths[widths.length - 1]) widths.push(w);
			const level = dotted ? Math.min(dotted.split(".").length - 1, 3) : Math.min(widths.length, 3);
			kids.push({ level: Math.min(level, (kids.at(-1)?.level ?? 0) + 1), text: cut(t, 100), status: done ? "done" : "todo" });
			total++;
		}
		return kids;
	});
}
export function planSteps(text: string): string[] {
	const found = numbered(text);
	if (!found.length) return [];
	const top = Math.min(...found.map((f) => f.indent));
	const outer = stepRun(found.filter((f) => f.indent === top));
	for (let i = 0; i < found.length; i++) {
		if (found[i].indent !== top || !/계획|단계|plan|할 일|진행 순서/i.test(found[i].text)) continue;
		const inner: Item[] = [];
		for (let j = i + 1; j < found.length && found[j].indent > top; j++) inner.push(found[j]);
		if (!inner.length) continue;
		const innerTop = Math.min(...inner.map((x) => x.indent));
		const steps = stepRun(inner.filter((x) => x.indent === innerTop));
		if (steps.length >= 2 && steps.length > outer.length) return steps;
	}
	return outer;
}

const userConfig = (): any => {
	const p = process.env.PI_COPILOT_USER_CONFIG || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "bridge.json");
	try {
		return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")) || {};
	} catch {
		return {};
	}
};
/** 계획을 승인하면 진행할 모델 {provider, id}: 내 설정 파일의 "plan_execute_model" (모델 id 나 provider/id. "same" 이면 바꾸지 않음),
 *  없으면 pi 의 기본 모델 (settings.json 의 defaultProvider·defaultModel). 고급 모델(GPT-6.2 Sol·Opus 5.5 등)은 사용량이 적어
 *  계획에만 쓰고, 진행은 기본 모델(GPT-6)로. explicit: provider/id 로 적음 (그때만 다른 제공자로도 바꿈) */
export function executeModel(cfg: any = userConfig(), settings: any = piSettings()): { provider: string; id: string; explicit: boolean } | null {
	const v = String(cfg.plan_execute_model ?? "").trim();
	if (v === "same") return null;
	const explicit = v.includes("/");
	const [provider, id] = explicit ? [v.slice(0, v.indexOf("/")), v.slice(v.indexOf("/") + 1)] : [String(settings.defaultProvider || ""), v || String(settings.defaultModel || "")];
	return provider && id ? { provider, id, explicit } : null;
}
/** 계획을 세울 모델 목록 {provider, id}: 내 설정 파일의 "plan_model" (모델 id 나 provider/id 의 문자열 또는 순서 목록).
 *  id 만 적으면 지금 모델과 같은 제공자에서 찾고, 빈 항목은 건너뜀 */
export function planModels(cur: { provider?: string } | undefined, cfg: any = userConfig()): { provider: string; id: string; explicit: boolean }[] {
	if (!cur?.provider) return [];
	const raw = Array.isArray(cfg.plan_model) ? cfg.plan_model : [cfg.plan_model];
	return raw.flatMap((x: any) => {
		const v = typeof x === "string" ? x.trim() : "";
		if (!v) return [];
		const explicit = v.includes("/");
		const [provider, id] = explicit ? [v.slice(0, v.indexOf("/")), v.slice(v.indexOf("/") + 1)] : [cur.provider, v];
		return provider && id ? [{ provider, id, explicit }] : [];
	});
}
/** 예전 문자열 설정과 단위 시험에서 쓰는 첫 계획 모델. 실제 전환은 모델 목록에서 찾을 수 있는 첫 항목을 고른다. */
export function planModel(cur: { provider?: string } | undefined, cfg: any = userConfig()): { provider: string; id: string; explicit: boolean } | null {
	return planModels(cur, cfg)[0] || null;
}
function piSettings(): any {
	try {
		const p = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "settings.json");
		return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")) || {};
	} catch {
		return {};
	}
}
/** 계획서 폴더 (작업 폴더 기준. 내 설정 파일의 "plan_dir", 기본 docs/plans. 절대 경로·.. 은 받지 않음) */
const planDir = (): string => {
	const t = String(userConfig().plan_dir || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
	return t && !t.startsWith("/") && !/^[a-zA-Z]:/.test(t) && !t.split("/").includes("..") ? t : "docs/plans";
};
const textOf = (m: any) => (typeof m?.content === "string" ? m.content : (m?.content || []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n"));
const READ_TOOLS = new Set(["read", "grep", "find", "ls", "wiki_search", "wiki_read", "docs_lookup", "ask_user"]);

// ── /review: 고급 모델로 리뷰 (2026-10-28) ─────────────────────────────
// 계획 모드의 '계획은 고급 모델, 진행은 기본 모델' 과 같은 방식: 같은 대화에서 모델만 리뷰 모델로 바꿔 한 번 리뷰하고 원래 모델로 돌아온다.
// 키트가 바뀐 내용(git status·diff·새 파일)을 모아 요청에 붙여, 리뷰 모델은 보통 도구 없이 답 하나로 끝낸다 (고급 모델은 사용량이 적음).
// 리뷰하는 동안은 읽기만 (REVIEW_TOOLS_MAX 번까지). 끝나면 '리뷰대로 고칠까요?' 를 묻고, 고치면 원래 모델로 요청한다.
export const DEFAULT_REVIEW_MODEL = "gpt-6"; // Copilot 을 쓸 때 기본 리뷰 모델 (내 설정 "review_model" 로 바꿈, "same" 이면 지금 모델)
export const REVIEW_TOOLS_MAX = 4;
export const REVIEW_DIFF_MAX = 30000;
export const REVIEW_TAG = "[리뷰]"; // 중계 서버는 이 표시가 있는 요청에 '이어서 하라' 부탁을 하지 않는다 (relay.py NO_TOOLS_RE, 계획 모드와 같게)
/** 리뷰 모델 {provider, id}: 내 설정 파일의 "review_model" (모델 id 나 provider/id. "same" 이면 null = 지금 모델).
 *  없으면 Copilot 모델을 쓰는 중일 때 DEFAULT_REVIEW_MODEL, 아니면(사내AI, API 키트의 vLLM 등) 지금 모델. 다른 제공자로는 provider/id 로 적었을 때만 */
export function reviewModel(cur: { provider?: string; id?: string } | undefined, cfg: any = userConfig()): { provider: string; id: string; explicit: boolean } | null {
	const v = String(cfg.review_model ?? "").trim();
	if (v === "same" || !cur?.provider) return null;
	if (!v) return cur.provider === "copilot" ? { provider: "copilot", id: DEFAULT_REVIEW_MODEL, explicit: false } : null;
	if (v.includes("/")) return { provider: v.slice(0, v.indexOf("/")), id: v.slice(v.indexOf("/") + 1), explicit: true };
	return { provider: cur.provider, id: v, explicit: false };
}
/** 바뀐 내용을 모으는 명령 (PC 의 bash 와 노트북에서 같게). '@@REVIEW <이름>' 줄로 나눔. 커밋이 없는 저장소는 스테이징한 것도 */
export const REVIEW_SCAN = [
	'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "@@REVIEW nogit"; exit 0; }',
	'echo "@@REVIEW status"; git status --short 2>/dev/null | head -60',
	"if git rev-parse --verify -q HEAD >/dev/null 2>&1; then",
	'  echo "@@REVIEW stat"; git diff HEAD --stat 2>/dev/null | tail -40',
	`  echo "@@REVIEW diff"; git diff HEAD 2>/dev/null | head -c ${REVIEW_DIFF_MAX}`,
	"else",
	'  echo "@@REVIEW stat"; { git diff --cached --stat; git diff --stat; } 2>/dev/null | tail -40',
	`  echo "@@REVIEW diff"; { git diff --cached; git diff; } 2>/dev/null | head -c ${REVIEW_DIFF_MAX}`,
	"fi",
	'echo "@@REVIEW new"; git ls-files --others --exclude-standard 2>/dev/null | head -8 | while IFS= read -r f; do',
	'  [ -f "$f" ] && [ "$(wc -c < "$f")" -lt 20000 ] && { echo "=== $f"; head -c 6000 "$f"; echo; }',
	"done",
	"true",
].join("\n");
/** 모은 내용 -> 부분별 글 (nogit: git 저장소가 아님) */
export function parseReviewScan(out: string): { nogit: boolean; status: string; stat: string; diff: string; fresh: string } {
	const parts: Record<string, string> = {};
	let name = "";
	for (const line of out.replace(/\r/g, "").split("\n")) {
		const m = line.match(/^@@REVIEW (\w+)$/);
		if (m) {
			name = m[1];
			parts[name] = "";
		} else if (name) parts[name] += `${line}\n`;
	}
	const t = (k: string) => (parts[k] || "").replace(/\s+$/, "");
	return { nogit: "nogit" in parts, status: t("status"), stat: t("stat"), diff: t("diff"), fresh: t("new") };
}
/** 리뷰 요청 글 (who: 리뷰 모델 이름, focus: /review 뒤에 적은 볼 점, fresh: /review --new 로 새 대화에서 하는 리뷰) */
export function reviewPrompt(scan: ReturnType<typeof parseReviewScan>, who: string, focus = "", fresh = false, gate?: { step: number; text: string }): string {
	const lines = [
		fresh
			? `${REVIEW_TAG} 리뷰만 하려고 새 대화를 열었습니다 (앞 대화는 없음). 아래 바뀐 내용을 ${who} 로 검토합니다. 이번 답에서는 파일을 바꾸지 말고, 찾은 것만 적어 주세요.`
			: `${REVIEW_TAG} 지금까지의 작업을 ${who} 로 검토합니다. 이번 답에서는 파일을 바꾸지 말고, 찾은 것만 적어 주세요.`,
		fresh
			? "- 볼 점: 바뀐 내용 자체의 버그 가능성, 예외·빈 값 처리, 보안(비밀번호·키·내부 주소가 코드에 들어감), 시험하지 않은 곳, 앞뒤가 맞지 않는 곳."
			: "- 볼 점: 이 대화에서 사용자가 요청한 것을 빠뜨리거나 다르게 한 곳, 버그 가능성, 예외·빈 값 처리, 보안(비밀번호·키·내부 주소가 코드에 들어감), 시험하지 않은 곳.",
		"- 적는 법: 심각한 것부터 하나마다 위치(파일:줄), 문제, 고칠 방법. 문제가 없으면 '문제 없음' 이라고 적으세요.",
		// 스킬 문서: 2026-10-28 실사용 시험에서 리뷰 모델이 debugging 스킬부터 읽음 (고급 모델은 도구마다 질문 하나)
		`- 아래 바뀐 내용으로 보통 충분합니다. 꼭 필요할 때만 read·grep 으로 프로젝트 파일을 더 보세요 (${REVIEW_TOOLS_MAX}번까지, 스킬 문서는 읽지 않아도 됨). ${fresh ? "바뀐 내용" : "이 대화에서 바꾼 것"} 위주로 봅니다.`,
	];
	if (gate) lines.push(`- 리뷰 관문: ${gate.step}단계(${gate.text})를 리뷰해 주세요. 이 단계에서 한 변경만 통과시킬 수 있는지 판단합니다.`);
	if (focus.trim()) lines.push(`- 사용자가 특히 볼 점: ${focus.trim()}`);
	if (scan.nogit) {
		lines.push("", "(작업 폴더가 git 저장소가 아니라 바뀐 내용을 모으지 못했습니다. 이 대화에서 바꾼 파일을 read 로 보고 검토하세요.)");
		return lines.join("\n");
	}
	if (!scan.status && !scan.diff && !scan.fresh) lines.push("", "(git 에 바뀐 것이 없습니다: 커밋한 뒤라면 이 대화에서 한 일을 보고 검토하세요.)");
	if (scan.status) lines.push("", "## git status", "```text", scan.status, "```");
	if (scan.stat) lines.push("", "## 바뀐 양 (git diff --stat)", "```text", scan.stat, "```");
	if (scan.diff) {
		const cut = scan.diff.length >= REVIEW_DIFF_MAX - 100 ? `\n(바뀐 내용이 길어 앞 ${REVIEW_DIFF_MAX}바이트만. 나머지는 필요하면 read 로)` : "";
		lines.push("", "## 바뀐 내용 (git diff)", "```diff", scan.diff, "```" + cut);
	}
	if (scan.fresh) lines.push("", "## 새 파일 (git 이 아직 모르는 파일, 앞부분)", "```text", scan.fresh, "```");
	return lines.join("\n");
}
/** 리뷰 답이 '문제 없음' 인지 (그때는 고칠지 묻지 않음): '문제 없음' 류의 말이 있고, 위치(파일:줄)를 하나도 적지 않았을 때 */
export const reviewClean = (text: string) =>
	/(문제|고칠 ?(것|점))(이|가|은|는)? ?없(습니다|음|어요|다)/.test(text) && !/[\w/.-]+\.[A-Za-z]{1,5}:\d+/.test(text);
export const REVIEW_FIX =
	"[리뷰 뒤 고치기] 방금 리뷰에서 찾은 것 가운데 이번 작업에 관계된 것을 고치고, 고친 뒤 실행·시험해 확인해 주세요. " +
	"리뷰가 틀렸다고 보이는 것은 고치지 말고 까닭을 적어 주세요. 사용자 승인이 필요한 일(운영 반영, 지우기 등)은 하지 말고 물어 주세요.";
// 리뷰 뒤 '다시 확인하기' (2026-11-05, Claude Code 의 리뷰가 찾은 것을 따로 검증하는 것을 보고): 지금 모델로 찾은 것을 코드로 확인만, 고치지 않음
export const VERIFY_TOOLS_MAX = 8;
export const REVIEW_VERIFY =
	`${REVIEW_TAG} (확인) 방금 리뷰에서 찾은 것이 맞는지 하나씩 실제 코드로 확인해 주세요. 이번 답에서는 파일을 바꾸거나 명령·시험을 실행하지 말고 read·grep 으로 읽기만 하세요 (${VERIFY_TOOLS_MAX}번까지). ` +
	"하나마다 번호, 위치(파일:줄), '맞음'·'아님'·'모름' 과 까닭을 한 줄로 적고, 끝에 '고칠 것:' 아래에 맞음인 것만 번호로 다시 적어 주세요 (없으면 '고칠 것 없음').";
export const REVIEW_FIX_VERIFIED =
	"[리뷰 뒤 고치기] 방금 확인에서 '맞음' 으로 본 것만 고치고, 고친 뒤 실행·시험해 확인해 주세요. '아님'·'모름' 은 고치지 마세요. " +
	"사용자 승인이 필요한 일(운영 반영, 지우기 등)은 하지 말고 물어 주세요.";
/** 확인 답이 '고칠 것 없음' 인지 */
export const verifyClean = (text: string) => /고칠 ?것[ :]*(이 |은 )?없/.test(text);
/** 확인 답 끝의 '고칠 것:' 목록(번호만, 또는 '고칠 것 없음')을 뺌: pi 가 고르기에 쓰는 형식이라 MR 댓글에는 넣지 않음
 *  (2026-11-05 실제 Copilot: '고칠 것:\n1\n2\n3' 이 댓글 끝에 남음). 그 줄 뒤에 번호가 아닌 글이 있으면 그대로 둠 */
export function dropFixList(text: string): string {
	const lines = text.replace(/\s+$/, "").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!/^\s*[*_]*고칠 ?것/.test(lines[i])) continue;
		const rest = lines.slice(i + 1);
		const onlyNums = (s: string) => /^\s*(?:[-*]\s*)?(?:\d+[.)]?\s*(?:[,、]\s*)?)*$/.test(s);
		if (!rest.every(onlyNums) || !/^\s*[*_]*고칠 ?것[*_]*\s*(?:[:：][*_\s\d.,、)-]*|(?:이 |은 )?없[^\n]*)$/.test(lines[i])) return text.trim();
		return lines.slice(0, i).join("\n").trim();
	}
	return text.trim();
}
/** 리뷰 답 -> GitLab MR 댓글 글 (Markdown. 번호 줄은 체크 목록, 파일:줄은 코드 표시). pi 는 올리지 않고 파일로만 남김 */
export function mrComment(found: string, o: { who: string; when: Date; focus?: string; verified?: string }): string {
	// 번호 줄은 체크 목록. 위치만 있는 줄('`a.py:6`', '**a.py:6**')도 체크 목록으로 하고, 그 아래 '문제:'·'고칠 방법:' 같은 줄은 들여 씀
	//  (2026-11-05 실제 Copilot 리뷰: 번호 없이 위치 줄 + 문제 줄 + 고칠 방법 줄로 답함)
	const LOC = /(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z]{1,5}:\d+(?:-\d+)?/;
	const fmt = (s: string) => {
		let inItem = false;
		return s
			.trim()
			.split("\n")
			.map((l) => {
				const bare = l.trim().replace(/^[*`]+|[*`:]+$/g, "");
				let x = l;
				if (/^\s*\d+[.)]\s+/.test(l)) [x, inItem] = [l.replace(/^(\s*)\d+[.)]\s+/, "$1- [ ] "), true];
				else if (new RegExp(`^${LOC.source}$`).test(bare)) [x, inItem] = [`- [ ] ${bare}`, true];
				else if (!l.trim() || /^\s*([-*#>]|\|)/.test(l)) inItem = false;
				else if (inItem && !/^\s/.test(l)) x = `  ${l}`;
				return x.replace(new RegExp(`(^|[\\s(\\]])(${LOC.source})(?=[\\s,).:]|$)`, "g"), "$1`$2`");
			})
			.join("\n");
	};
	const p = (x: number) => String(x).padStart(2, "0");
	const d = o.when;
	const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
	return [
		`### 코드 리뷰 (pi /review · ${o.who} · ${when})`,
		...(o.focus?.trim() ? [`볼 점: ${o.focus.trim()}`] : []),
		"",
		fmt(found),
		...(o.verified?.trim() ? ["", "#### 다시 확인한 결과", "", fmt(dropFixList(o.verified))] : []),
		"",
		o.verified?.trim() ? "_pi 가 모델로 만든 리뷰이고, 찾은 것은 코드로 다시 확인했습니다. 올리기 전에 한 번 더 보세요._" : "_pi 가 모델로 만든 리뷰입니다. 틀린 것이 있을 수 있으니 확인한 뒤 올리세요._",
		"",
	].join("\n");
}

// ── 할 일 목록: todo 도구, /todo (2026-11-02) ─────────────────────────────
// 사용자 요청: 지금 작업의 할 일을 pi 가 도는 PC 의 브라우저에서 단계별로 보고, 전체 진행과 시작·끝 시각도 보기.
//  localhost 서버 대신 HTML 파일 (~/.pi/agent/todo/board.html, 2026-11-02.1 은 프로젝트마다 <프로젝트>.html): 브라우저가 3초마다 옆의 .data.js 만 다시 읽는다.
//  모델은 목록과 상태만 보내고, 시각·진행률은 이 확장이 적는다 (모델이 적은 시각은 믿기 어려움). 승인한 계획의 단계도 같은 목록으로
export type TodoStatus = "todo" | "doing" | "done";
/** text 는 모델이 보낸 글 그대로 (같은 단계인지 볼 때와 모델에게 다시 알릴 때 씀). title 은 todo_title_model 이 다듬은 화면용 제목 */
export type TodoItem = { level: number; text: string; status: TodoStatus; started: number | null; ended: number | null; approx?: boolean } & Partial<{ id: string; title: string; note: string; files: string[]; acceptance: string }>;
export type RemovedStep = {
	text: string;
	path?: string;
	level: number;
	status: "done" | "doing";
	started: number | null;
	ended: number;
	approx?: boolean;
	at: number;
	why: "dropped" | "reopened" | "reset";
};
export const REMOVED_MAX = 50;
/** P2-2: 계획 재편 이력(planHistory) 상한 */
export const PLAN_HISTORY_MAX = 20;
/** P2-2: 의도적 단계 재편·통폐합 이력 (removed 와 분리, 위젯은 계획 변경 배지로만 표시) */
export type PlanHistoryEntry = { at: number; kind: "replan" | "merge"; fromCount: number; toCount: number; dropped: RemovedStep[] };
export type TodoState = {
	v: 1;
	project: string;
	cwd: string;
	remote: boolean;
	source: "todo" | "plan";
	request: string;
	/** P1-1: 작업 제목 (taskTitle 이 있으면 그 글, 정제된 lastReq). 예전 작업판에는 없음 */
	title?: string;
	created: number;
	updated: number;
	updates: number;
	items: TodoItem[];
	removed?: RemovedStep[];
	/** P2-2: 의도적 단계 재편 이력 (removed 와 분리) */
	planHistory?: PlanHistoryEntry[];
	// 목록이 다 끝나지 않은 채 요청이 끝난 때 (모델이 남은 단계를 고치지 않고 답을 끝냄). 목록을 고치거나 다음 요청이 시작되면 지움
	stopped?: number | null;
};
type TodoLine = { level: number; text: string; status: TodoStatus } & Partial<{ id: string; note: string; files: string[]; acceptance: string }>;
type TodoMeta = { project: string; cwd: string; remote: boolean; request: string; source?: "todo" | "plan"; title?: string };
export const TODO_MAX = 60;
const TODO_MARKS: Record<string, TodoStatus> = { "": "todo", " ": "todo", "~": "doing", ">": "doing", "-": "doing", "/": "doing", "*": "doing", x: "done", X: "done", v: "done", V: "done", "✓": "done", "✔": "done" };
export const TODO_GUIDE =
	"세 단계가 넘는 작업은 시작할 때 todo 로 할 일 목록(단계와, 필요하면 두 칸 들여 쓴 하위 단계)을 만들고, 단계를 시작하거나 끝낼 때 목록 전체를 다시 보낸다. " +
	"todo 는 그때 할 다른 도구와 같은 답에 함께 보낸다 (todo 만 따로 보내지 않음). 간단한 질문이나 한두 단계 작업에는 쓰지 않는다";
const TODO_HELP = "목록을 읽지 못했습니다. text 에 '- [ ] 할 일' 처럼 한 줄에 하나씩 적어 주세요 ([~] 하는 중, [x] 끝남, 하위 단계는 두 칸 들여 씀)";
export const TODO_PLAN_MODE =
	"계획 모드라 할 일 목록은 그대로 두었습니다. 계획은 답에 번호를 붙인 단계로 적어 주세요 (사용자가 계획을 승인하면 그 단계로 목록이 바뀝니다)";
// 목록을 만든 뒤 작업이 이어지는데 고치지 않으면 도구 결과에 짧은 안내 (2026-11-02 실사용 시험: 처음에 만들고 끝에 한 번에 [x] 만 보내
//  단계마다의 시각이 모두 어림이 됨). 목록을 고친 뒤 다른 도구가 이만큼 쓰이면 한 번만 안내한다 (2026-12-05 P0-3: 읽기 도구는 세지 않고,
//  설정 todo_nudge_at·todo_gate_at·todo_gate_mode 로 조정. 기본 6/15/block)
export const TODO_NUDGE_AT = 6;
export const TODO_NUDGE_AGAIN = 15;
/** todo_confirm 에서 '등록하지 않음' 을 고른 뒤 todo 결과 (그 요청 동안 같은 글) */
export const TODO_CONFIRM_SKIPPED = "사용자가 이 목록을 작업판에 올리지 않기로 했습니다. 이번 요청에서는 todo 를 다시 부르지 말고 그대로 진행하세요.";
/** 단계 바꿈 확인에서 '바꾸지 않음' 을 고른 뒤 todo 결과 */
const TODO_STEP_CONFIRM_CANCELLED = "사용자가 단계를 바꾸지 않기로 했습니다. 지금 작업의 단계는 그대로입니다. 진행은 답에 [N단계 완료] 로 알려 주세요.";
// 강제 (2026-11-06 사용자: 성능이 낮은 모델 위주라 지침·알림만으로는 안 됨). TODO_NUDGE_AGAIN 번째부터 쓰기·실행을 막고, 답 이만큼을 막아도 고치지 않으면 그 요청 동안 풀어 줌.
//  요청 끝에 표시가 안 맞으면 요청마다 한 번 돌려보냄. 끄기: /hooks off todo (내 설정 파일의 "todo_enforce": false)
export const TODO_GATE_TRIES = 2;
export const todoNudge = (cur: string, plan = 0, last = false) =>
	`[할 일 목록] 목록을 고친 뒤로 작업이 이어졌습니다. 끝낸 단계나 새로 시작한 단계가 있으면 다음 블록과 같은 답에 ` +
	`${plan ? `todo 로 계획의 ${plan}개 단계를 같은 차례로 보내 고쳐 주세요 (또는 답에 "[N단계 완료]")` : "todo 로 목록 전체를 고쳐 보내세요"}${cur ? ` (목록에서 지금 하는 중: ${cur})` : ""}.` +
	(last ? " 고치지 않으면 다음 쓰기·실행은 막힙니다." : "");
/** 승인한 계획을 진행하는 중에 모델이 todo 로 보낸 목록: 맨 위 단계 수가 계획과 같으면 단계 글은 계획대로 두고 진행(과 하위 단계)만 받음.
 *  다르면 null (목록을 바꾸지 않음). 2026-11-04 실제 Copilot: 승인 바로 뒤 모델이 제 글로 쓴 8단계를 todo 로 보내, 글이 겹치지 않아 계획 목록이 새 목록으로 바뀜
 *  (단계 수가 적었으면 계획의 단계가 사라짐) */
export function fitPlan(plan: TodoState, lines: TodoLine[]): TodoLine[] | null {
	const tops = plan.items.flatMap((it, i) => (it.level === 0 ? [i] : []));
	if (lines.filter((l) => l.level === 0).length !== tops.length) return null;
	const out: TodoLine[] = [];
	let k = -1;
	lines.forEach((l, i) => {
		if (l.level !== 0) return void out.push({ ...l });
		k++;
		// P1-1: id·note·files·acceptance 보존 — 새 목록이 보내지 않은 필드는 계획(앞 목록)의 것을 그대로 이어 감
		out.push({ ...l, text: plan.items[tops[k]].text, id: plan.items[tops[k]].id ?? l.id, note: l.note ?? plan.items[tops[k]].note, files: l.files ?? plan.items[tops[k]].files, acceptance: l.acceptance ?? plan.items[tops[k]].acceptance });
		// 모델이 하위 단계를 보내지 않은 단계: 계획의 하위 작업은 그대로 둠 (2026-11-05: 하위 작업이 든 계획. 끝났다고 하면 하위도 끝남)
		if (i + 1 < lines.length && lines[i + 1].level > 0) return;
		const end = k + 1 < tops.length ? tops[k + 1] : plan.items.length;
		for (let j = tops[k] + 1; j < end; j++) out.push({ level: plan.items[j].level, text: plan.items[j].text, status: l.status === "done" ? "done" : plan.items[j].status, id: plan.items[j].id, note: plan.items[j].note, files: plan.items[j].files, acceptance: plan.items[j].acceptance });
	});
	return out;
}
export const todoPlanKeep = (n: number) =>
	`승인한 계획의 단계 목록(${n}단계)이 이미 있어 목록은 그대로 두었습니다. 진행은 답에 "[N단계 완료]" 라고 적거나, todo 로 같은 ${n}개 단계를 같은 차례로 보내 고치세요 (하위 단계는 두 칸 들여 씀)`;

/** 목록을 읽은 결과. skipped 목록 모양이 아니라 뺀 줄, over TODO_MAX 를 넘어 뺀 줄 수, marks 글에서 뗀 진행 표시 수 */
export type TodoRead = { lines: TodoLine[]; skipped: string[]; over: number; marks: number };
/** todo 도구의 text -> 항목. 한 줄에 하나: '- [ ] 할 일', '- [~] 하는 중', '- [x] 끝남'. 들여쓰기(두 칸)나 '1.2' 같은 번호가 하위 단계. '[x] 할 일' 처럼 칸만 있어도 읽음 */
export function readTodo(text: unknown): TodoRead {
	const out: TodoLine[] = [];
	const widths: number[] = [];
	const r: TodoRead = { lines: out, skipped: [], over: 0, marks: 0 };
	for (const line of String(text ?? "").replace(/\r/g, "").split("\n")) {
		const m = line.match(/^([ \t]*)(?:[-*+•]|(\d{1,3}(?:\.\d{1,3})*)[.)]?)[ \t]+(?:\[([^\]]?)\][ \t]*)?(.*\S)/);
		const b = m ? null : line.match(/^([ \t]*)\[([^\]]?)\][ \t]*(.*\S)/);
		if (!m && !b) {
			// 제목('할 일:')·코드 울타리는 목록이 아닌 줄로 치지 않음
			if (line.trim() && !/^\s*(?:```|#)/.test(line) && !/[:：]\s*$/.test(line)) r.skipped.push(line.trim());
			continue;
		}
		const body = m ? m[4] : (b as RegExpMatchArray)[3];
		const mark = m ? m[3] : (b as RegExpMatchArray)[2];
		if (/^\[.?\]$/.test(body)) continue;
		// 글에 적은 진행 표시 '(끝남)'·'(완료)'·✅·'(하던 중)' 도 진행으로 읽고 글에서 뗌. 끝남은 칸이 비어 있어도 끝남
		//  P1-1: 제목 끝 [id:p1] 태그는 stripMarks 전에 먼저 떼어 (id 로 받고) 태그 자체가 진행 표시로 오독되지 않게 함
		const tagged = String(body).replace(/\*\*/g, "").trim();
		const idTag = tagged.match(/^(.*?)\s*\[id:([^\s\]]+)\]\s*$/);
		const raw = (idTag ? idTag[1] : tagged).trim();
		const item0 = idTag ? idTag[2] : undefined;
		const text = stripMarks(raw);
		if (!text) continue;
		if (out.length >= TODO_MAX) {
			r.over++;
			continue;
		}
		if (text !== raw) r.marks++;
		const box: TodoStatus = mark === undefined ? "todo" : (TODO_MARKS[mark] ?? "todo");
		const status: TodoStatus = DONE_END_RE.test(raw) || DONE_START_RE.test(raw) ? "done" : box === "todo" && DOING_END_RE.test(raw) ? "doing" : box;
		const width = (m ? m[1] : (b as RegExpMatchArray)[1]).replace(/\t/g, "  ").length;
		while (widths.length && width < widths[widths.length - 1]) widths.pop();
		if (!widths.length || width > widths[widths.length - 1]) widths.push(width);
		const level = m?.[2]?.includes(".") ? m[2].split(".").length - 1 : widths.length - 1; // '1.2' 는 번호대로
		out.push({ level, text: cut(text, 120), status, ...(item0 ? { id: item0 } : {}) });
	}
	// 첫 항목은 0 단계부터, 한 번에 한 단계씩만 깊어지게 (3 단계까지)
	for (let i = 0; i < out.length; i++) out[i].level = i === 0 ? 0 : Math.min(out[i].level, out[i - 1].level + 1, 3);
	return r;
}
export const parseTodo = (text: unknown): TodoLine[] => readTodo(text).lines;
/** P1-1 구조화 입력(items) 검증 + DFS 평탄화: 중복 id·없는 parent·순환 거부, 부모 직후 자식이 연속 배치, 깊이 최대 3.
 *  오류면 오류 글자 배열을, 정상이면 TodoLine[] 을 준다 (items 는 {id,title,status,parent?,note?,files?,acceptance?} 배열) */
export function normalizeStructuredTodo(items: any[]): { lines?: TodoLine[]; errors?: string[] } {
	const errors: string[] = [];
	const byId = new Map<string, any>();
	for (const it of items || []) {
		const id = String(it?.id ?? "").trim();
		if (!id || id.length > 32) { errors.push("항목 id 가 없거나 길다 (1~32자)"); continue; }
		if (byId.has(id)) errors.push(`항목 id '${id}' 가 중복입니다 (같은 id 로 한 번만 보내 주세요)`);
		else byId.set(id, it);
	}
	for (const it of items || []) {
		const p = it?.parent;
		if (p && !byId.has(String(p))) errors.push(`항목 '${String(it?.id ?? "?")}' 의 parent '${p}' 가 목록에 없습니다`);
	}
	// 순환 확인 (visited/stack)
	if (!errors.length) {
		const state = new Map<string, 0 | 1 | 2>();
		const walk = (id: string): boolean => {
			if (state.get(id) === 2) return true;
			if (state.get(id) === 1) return void errors.push(`항목 id 사이클: '${id}'`);
			state.set(id, 1);
			const it = byId.get(id);
			if (it?.parent && !walk(String(it.parent))) state.set(id, 2);
			else state.set(id, 2);
			return errors.length > 0;
		};
		for (const id of [...byId.keys()]) if (!errors.length) walk(id);
	}
	if (errors.length) return { errors };
	// DFS 평탄화: 입력 순서가 뒤섞여도 부모 직후 자식이 연속 배치
	const kids = new Map<string, any[]>();
	const roots: any[] = [];
	for (const it of items) {
		if (it?.parent) {
			const p = String(it.parent);
			if (!kids.has(p)) kids.set(p, []);
			kids.get(p)!.push(it);
		} else roots.push(it);
	}
	for (const [p, ks] of kids) ks.sort((a, b) => items.indexOf(a) - items.indexOf(b));
	const out: TodoLine[] = [];
	const push = (it: any, level: number) => {
		const line: TodoLine = { level, text: String(it.title ?? "").trim().slice(0, 120), status: it.status === "doing" ? "doing" : it.status === "done" ? "done" : "todo", id: String(it.id) };
		if (it.note) line.note = String(it.note).slice(0, 500);
		if (Array.isArray(it.files) && it.files.length) line.files = it.files.map(String).slice(0, 8);
		if (it.acceptance) line.acceptance = String(it.acceptance).slice(0, 200);
		out.push(line);
		for (const k of kids.get(String(it.id)) || []) if (level < 3) push(k, level + 1);
	};
	for (const r of roots) push(r, 0);
	if (!out.length) return { errors: ["항목이 비어 있습니다"] };
	if (out.length > TODO_MAX) return { errors: [`${TODO_MAX}개까지 받습니다 (지금 ${out.length}개)`] };
	return { lines: out };
}
/** P1-1 공통 매칭: ① 같은 id → ② textKey 일치 → ③ 같은 번호 + nearText (호출측에서 번호·nearText 판정과 함께 사용) */
export function itemMatch(oldItem: { id?: string; text: string }, newLine: TodoLine): "id" | "text" | "near" | null {
	if (oldItem.id && newLine.id && oldItem.id === newLine.id) return "id";
	if (textKey(oldItem.text) === textKey(newLine.text)) return "text";
	return null;
}
/** 신규 작업 전체가 [ ] 면 첫 leaf 만 doing 으로 승격 (mergeTodo 순수 함수 시험은 여기 안 거침) */
export function promoteFirstTodo(lines: TodoLine[]): TodoLine[] {
	if (!lines.length || lines.every((l) => l.status !== "todo")) return lines;
	if (lines.some((l) => l.status !== "todo")) return lines; // 이미 진행 표시가 있으면 그대로
	const out = lines.map((l) => ({ ...l }));
	const firstLeaf = out.findIndex((l, i) => !(i + 1 < out.length && out[i + 1].level > l.level));
	if (firstLeaf >= 0) out[firstLeaf].status = "doing";
	return out;
}
/** todo 결과에 덧붙이는 말: 읽지 못한 것·뜻이 바뀐 것을 '고쳤습니다' 만으로 넘기지 않음 (2026-11-06 사용자: 체크가 안 됐는데 성공으로 답해 모델이 된 줄 앎).
 *  prev·next 는 같은 작업을 고칠 때의 앞뒤 목록 */
export function todoNotes(
	r: TodoRead,
	prev: { items: TodoItem[] } | null = null,
	next: { items: TodoItem[] } | null = null,
	removed?: RemovedStep[],
): string[] {
	const out: string[] = [];
	if (r.skipped.length) out.push(`목록 모양이 아니라 넣지 않은 줄 ${r.skipped.length}개: ${r.skipped.slice(0, 3).map((s) => `'${cut(s, 40)}'`).join(", ")}${r.skipped.length > 3 ? " …" : ""} ('- [ ] 할 일' 모양으로 보내 주세요)`);
	if (r.over) out.push(`${TODO_MAX}개까지만 받아 뒤의 ${r.over}개는 넣지 않았습니다 (단계를 묶어 ${TODO_MAX}개 안으로 보내 주세요)`);
	if (r.marks) out.push(`글에 적은 진행 표시 ${r.marks}개는 체크로 읽고 글에서 뺐습니다 (진행은 [x]·[~] 로 적어 주세요)`);
	if (prev && next) {
		// P1-1: 같은 id 가 있으면 글이 달라도 같은 단계 (제목만 바뀐 경우 거짓 '목록에서 빠졌습니다' 경고 방지)
		const now = new Map(next.items.map((it) => [textKey(it.text), it.status]));
		const nowIds = new Set(next.items.map((it) => it.id).filter(Boolean) as string[]);
		const gone = (it: TodoItem) => (it.id ? !nowIds.has(it.id) : !now.has(textKey(it.text)));
		const back = prev.items.filter((it) => it.status === "done" && now.has(textKey(it.text)) && now.get(textKey(it.text)) !== "done");
		if (back.length) out.push(`끝났던 단계 ${back.length}개가 다시 안 끝난 것으로 바뀌었습니다 ('${cut(back[0].text, 40)}'${back.length > 1 ? " 등" : ""}). 실수면 [x] 로 다시 보내 주세요`);
		if (removed === undefined) {
			if (next.items.length < prev.items.length) out.push(`단계 수가 ${prev.items.length}개에서 ${next.items.length}개로 줄었습니다. 빠뜨린 것이면 목록 전체를 다시 보내 주세요`);
		} else {
			const unstarted = prev.items.filter((it, idx) => !hasKids(prev.items, idx) && it.status === "todo" && gone(it));
			if (unstarted.length) {
				const names = unstarted.slice(0, 3).map((it) => `'${cut(it.text, 40)}'`).join(", ") + (unstarted.length > 3 ? " …" : "");
				out.push(`시작하지 않은 단계 ${names} 가 목록에서 빠졌습니다. 빠뜨린 것이면 그 단계만 다시 넣어 보내 주세요`);
			}
		}
	}
	return out;
}

/** 항목 번호: 1, 1.1, 1.2, 2 ... */
export function todoNumbers(items: { level: number }[]): string[] {
	const c: number[] = [];
	return items.map((it) => {
		c.length = it.level + 1;
		c[it.level] = (c[it.level] || 0) + 1;
		return Array.from(c, (x) => x || 1).join(".");
	});
}
const hasKids = (items: { level: number }[], i: number) => i + 1 < items.length && items[i + 1].level > items[i].level;
function endTodo(it: TodoItem, now: number, since: number) {
	it.status = "done";
	if (it.ended === null) it.ended = now;
	if (it.started === null) [it.started, it.approx] = [since, true]; // 시작을 알리지 않고 끝남: 앞 목록을 받은 때부터 (어림)
}
/** 하위 단계가 있는 항목: 상태·시작·끝을 하위 단계로 (모두 끝나면 끝남, 하나라도 시작했으면 하는 중) */
function rollUp(items: TodoItem[]) {
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i];
		const kids: TodoItem[] = [];
		for (let j = i + 1; j < items.length && items[j].level > it.level; j++) if (items[j].level === it.level + 1) kids.push(items[j]);
		if (!kids.length) continue;
		const all = kids.every((k) => k.status === "done");
		it.status = all ? "done" : kids.some((k) => k.status !== "todo") || it.status === "doing" ? "doing" : "todo";
		// 시작 = 자기와 하위 단계 가운데 가장 이른 시각. 어림(~)은 그 시각이 어림일 때만 (같으면 어림이 아닌 쪽)
		const starts = [it, ...kids].filter((x) => x.started !== null).sort((a, b) => (a.started as number) - (b.started as number) || Number(!!a.approx) - Number(!!b.approx));
		it.started = starts.length ? starts[0].started : null;
		const approx = !!starts[0]?.approx;
		it.ended = all ? Math.max(...kids.map((k) => k.ended ?? 0)) : null;
		if (approx) it.approx = true;
		else delete it.approx;
	}
}
function durText(ms: number): string {
	let s = Math.max(0, Math.round(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	s = s % 60;
	return h ? `${h}시간 ${m}분` : m ? `${m}분 ${s}초` : `${s}초`;
}
export function unionDuration(spans: { started: number | null | undefined; ended: number }[]): { ms: number; known: number } {
	let known = 0;
	const intervals: [number, number][] = [];
	for (const s of spans) {
		if (s.started !== null && s.started !== undefined) {
			known++;
			if (s.ended > s.started) intervals.push([s.started, s.ended]);
		}
	}
	if (!intervals.length) return { ms: 0, known };
	intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let ms = 0;
	let curStart = intervals[0][0];
	let curEnd = intervals[0][1];
	for (let i = 1; i < intervals.length; i++) {
		const [st, en] = intervals[i];
		if (st <= curEnd) {
			if (en > curEnd) curEnd = en;
		} else {
			ms += curEnd - curStart;
			curStart = st;
			curEnd = en;
		}
	}
	ms += curEnd - curStart;
	return { ms, known };
}
function removedSummary(rm: RemovedStep[] | undefined): { count: number; time: string } | null {
	if (!rm?.length) return null;
	const { ms, known } = unionDuration(rm);
	return { count: rm.length, time: known ? durText(ms) : "?" };
}
const removedLabel = (s: { removed?: RemovedStep[] }): string => {
	const r = removedSummary(s.removed);
	return r ? ` · 뺀 단계 ${r.count}개 (${r.time})` : "";
};
/** P2-2: 뜻있는 계획 재편·통폐합 이력은 '계획 변경 N건' 으로 따로 표시 (removed 노이즈와 분리) */
const planHistoryLabel = (s: { planHistory?: PlanHistoryEntry[] }): string =>
	s.planHistory?.length ? ` · 계획 변경 ${s.planHistory.length}건` : "";
function removedNotice(added: RemovedStep[]): string {
	if (!added.length) return "";
	const drops = added.filter((r) => r.why === "dropped");
	const reopens = added.filter((r) => r.why === "reopened" || r.why === "reset");
	const parts: string[] = [];
	if (drops.length) {
		const done = drops.filter((r) => r.status === "done").length;
		const doing = drops.length - done;
		const sub = [...(done ? [`끝남 ${done}`] : []), ...(doing ? [`하던 중 ${doing}`] : [])].join(", ");
		parts.push(`목록에서 뺀 단계 ${drops.length}개(${sub})는 작업 기록에 남겼습니다. 다시 넣지 않아도 됩니다.`);
	}
	if (reopens.length) {
		// reopened = 끝난 단계를 다시 엶, reset = 하던 단계를 할 일로 되돌림
		const hasReset = reopens.some((r) => r.why === "reset");
		const hasReopen = reopens.some((r) => r.why === "reopened");
		const what = hasReset && hasReopen ? "다시 열거나 되돌린" : hasReset ? "되돌린" : "다시 연";
		parts.push(`${what} 단계 ${reopens.length}개의 앞서 쓴 시간은 작업 기록에 남겼습니다.`);
	}
	return parts.join(" ");
}
/** 글이 '조금 고친 것'인지: 한쪽 글이 다른 쪽을 포함하거나, 글자 2개 묶음 Dice 계수 0.5 이상 */
function nearText(a: string, b: string): boolean {
	const sa = textKey(a);
	const sb = textKey(b);
	if (!sa || !sb) return false;
	const ca = sa.replace(/\s+/g, "");
	const cb = sb.replace(/\s+/g, "");
	if (Math.min(ca.length, cb.length) < 2) {
		const [sh, lg] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
		return sh === lg || lg.startsWith(`${sh} `) || lg.startsWith(`${sh}(`);
	}
	if (sa.includes(sb) || sb.includes(sa) || ca.includes(cb) || cb.includes(ca)) return true;
	const ma = new Map<string, number>();
	for (let i = 0; i < ca.length - 1; i++) {
		const g = ca.slice(i, i + 2);
		ma.set(g, (ma.get(g) || 0) + 1);
	}
	let hit = 0;
	for (let i = 0; i < cb.length - 1; i++) {
		const g = cb.slice(i, i + 2);
		const n = ma.get(g) || 0;
		if (n > 0) {
			hit++;
			ma.set(g, n - 1);
		}
	}
	return (2 * hit) / (ca.length - 1 + (cb.length - 1)) >= 0.5;
}
/** 새로 받은 목록에 앞 목록의 시각을 이어 붙인다 (같은 단계·같은 글, 아니면 같은 번호의 자리). 하는 중이 되면 시작, 끝나면 끝 시각 */
export function mergeTodo(
	prev: TodoState | null,
	lines: TodoLine[],
	now: number,
	meta: TodoMeta,
	opts?: { sameTask?: boolean; replan?: boolean; range?: { from: number; to: number }; outRemoved?: RemovedStep[] },
): TodoState {
	const old = prev?.items || [];
	const key = textKey;
	const [oldNo, newNo] = [todoNumbers(old), todoNumbers(lines)];
	const oldPath: (string | undefined)[] = [];
	const oldTop: number[] = [];
	{
		const stack: string[] = [];
		let topN = 0;
		for (const o of old) {
			if (o.level === 0) topN++;
			stack.length = o.level;
			oldPath.push(o.level > 0 ? stack.filter(Boolean).join(" > ") : undefined);
			oldTop.push(topN);
			stack[o.level] = o.text;
		}
	}
	const used = new Set<number>();
	const find = (ok: (o: TodoItem, k: number) => boolean) => {
		const j = old.findIndex((o, k) => !used.has(k) && ok(o, k));
		if (j >= 0) used.add(j);
		return j;
	};
	// P1-1 itemMatch 우선순위: ① 둘 다 id가 있으면 id 일치 → ② textKey 일치. (조건만 따로find에서 used 처리해 두 번째 find가 항상 -1을 받는 잘못을 막음)
	const match = lines.map((p) => find((o) => o.level === p.level && (!!p.id && !!o.id ? o.id === p.id : key(o.text) === key(p.text))));
	const fresh = !prev || used.size === 0; // 글이 같은 단계가 하나도 없으면 새 작업 (앞 목록의 시각을 쓰지 않음)
	// 글만 조금 고친 단계: 같은 번호의 자리 (전혀 다른 글이면 시각을 물려받지 않고 옛 단계는 dropped 로 기록)
	if (!fresh) {
		lines.forEach((p, i) => {
			if (match[i] >= 0) return;
			const k = find((o, idx) => o.level === p.level && oldNo[idx] === newNo[i]);
			if (k < 0) return;
			if (nearText(old[k].text, p.text)) match[i] = k;
		});
	}
	const same = !!prev && (!fresh || !!opts?.sameTask);
	const items: TodoItem[] = lines.map((p, i) => {
		const o = !fresh && match[i] >= 0 ? old[match[i]] : null;
		const it: TodoItem = { level: p.level, text: p.text, status: p.status, started: o?.started ?? null, ended: o?.ended ?? null };
		// P1-1: id·note·files·acceptance 보존 (새 목록에 없으면 앞 목록 것을 이어 감 — 제목·메모만 바뀐 경우에도 같은 단계)
		const id = p.id ?? o?.id;
		const note = p.note ?? o?.note;
		const files = p.files ?? o?.files;
		const acceptance = p.acceptance ?? o?.acceptance;
		if (id) it.id = id;
		if (note) it.note = note;
		if (files?.length) it.files = files;
		if (acceptance) it.acceptance = acceptance;
		if (o?.title && o.text === p.text) it.title = o.title;
		if (o?.approx) it.approx = true;
		if (p.status === "todo") [it.started, it.ended, it.approx] = [null, null, undefined];
		if (p.status === "doing") {
			const reopened = o?.status === "done";
			[it.ended, it.started, it.approx] = [null, reopened ? now : (it.started ?? now), reopened ? undefined : it.approx];
		}
		return it;
	});
	const since = same ? (prev as TodoState).updated : now;
	for (let i = 0; i < items.length; i++) {
		if (lines[i].status !== "done") continue;
		endTodo(items[i], now, since);
		// 하위 단계가 있는 단계를 끝났다고 하면 아직 체크하지 않은 하위 단계도 끝난 것으로
		for (let j = i + 1; j < items.length && items[j].level > items[i].level; j++) if (items[j].status !== "done") endTodo(items[j], now, since);
	}
	for (const it of items) if (it.approx === undefined) delete it.approx;
	// P1-1 지연 발급: 계획(plan) 이거나 앞 목록·새 목록에 id 가 있을 때만, 판정·dropped 계산이 끝난 뒤에도
	//  id 가 없는 새 항목에 겹치지 않는 미사용 p<max+1>(하위 p<top>.<k>) 번호를 붙임. 텍스트 전용 목록은 id 없이 동작.
	if (meta.source === "plan" || old.some((o) => o.id) || lines.some((l) => l.id)) {
		const usedIds = [...old, ...items].flatMap((x) => (x.id ? [x.id] : []));
		let maxTop = 0;
		for (const id of usedIds) maxTop = Math.max(maxTop, Number(String(id).match(/^p(\d+)/)?.[1] || 0));
		for (const it of items) {
			if (it.id) continue;
			if (it.level === 0) it.id = `p${++maxTop}`;
			else {
				const topId = items.slice(0, items.indexOf(it)).filter((x) => x.level === 0).at(-1)?.id || `p${maxTop}`;
				const n = Math.max(0, ...usedIds.filter((x) => x.startsWith(`${topId}.`)).map((x) => Number(x.slice(topId.length + 1)) || 0));
				it.id = `${topId}.${n + 1}`;
			}
			usedIds.push(it.id); // 방금 붙인 id 도 다음 채번이 보도록 (하위 둘이 p2.1 을 같이 받지 않게)
		}
	}
	rollUp(items);
	const added: RemovedStep[] = [];
	if (same) {
		const oldToNew = new Map<number, number>();
		match.forEach((k, i) => { if (k >= 0) oldToNew.set(k, i); });
		const rg = opts?.range;
		for (let k = 0; k < old.length; k++) {
			if (hasKids(old, k)) continue;
			const o = old[k];
			if (o.status !== "done" && o.status !== "doing") continue;
			if (rg && (oldTop[k] < rg.from || oldTop[k] > rg.to)) continue;
			let why: RemovedStep["why"] | null = null;
			if (oldToNew.has(k)) {
				const ni = oldToNew.get(k)!;
				if (o.status === "done" && items[ni].status !== "done") why = "reopened";
				else if (o.status === "doing" && items[ni].status === "todo") why = "reset";
			} else why = "dropped";
			if (!why) continue;
			added.push({
				text: o.text,
				...(oldPath[k] ? { path: oldPath[k] } : {}),
				level: o.level,
				status: o.status,
				started: o.started,
				ended: o.status === "done" ? (o.ended ?? now) : now,
				...(o.approx ? { approx: true } : {}),
				at: now,
				why,
			});
		}
		opts?.outRemoved?.push(...added);
	}
	const removed = same ? [...(prev?.removed || []), ...(opts?.replan ? [] : added)].slice(-REMOVED_MAX) : [];
	return {
		v: 1,
		project: meta.project,
		cwd: meta.cwd,
		remote: meta.remote,
		source: meta.source || "todo",
		request: (same ? prev?.request || meta.request : meta.request) || "",
		...(meta.title || same && prev?.title ? { title: (meta.title || prev!.title)! } : {}),
		created: same ? (prev as TodoState).created : now,
		updated: now,
		updates: same ? (prev as TodoState).updates + 1 : 1,
		items,
		...(removed.length ? { removed } : {}),
		...(opts?.replan && added.length ? { planHistory: [...(prev?.planHistory || []), { at: now, kind: (lines.length < old.length ? "merge" : "replan") as "merge" | "replan", fromCount: old.length, toCount: lines.length, dropped: added }].slice(-PLAN_HISTORY_MAX) } : same && prev?.planHistory?.length ? { planHistory: prev.planHistory } : {}),
	};
}
/** 승인한 계획의 단계 -> 목록 (첫 단계는 하는 중. P1-1: p1..pN id 는 mergeTodo 의 지연 발급이 붙임) */
export const planTodo = (steps: string[], now: number, meta: TodoMeta): TodoState =>
	mergeTodo(null, steps.map((text, i) => ({ level: 0, text, status: i === 0 ? "doing" : "todo" })), now, { ...meta, source: "plan" });
/** 계획을 다듬어 다시 승인: 끝나지 않은 목록(prev)이 있으면 이어 붙임. 앞 목록에서 끝난 단계와 글이 같거나 (끝남) 을 붙인 단계는 끝남,
 *  남은 첫 단계가 하는 중. 같은 단계의 시작·끝 시각과 처음 요청은 이어 감 (겹치는 단계가 없으면 mergeTodo 가 새 목록으로) */
export function replanTodo(prev: TodoState | null, steps: string[], now: number, meta: TodoMeta, kids: TodoLine[][] = [], opts?: { sameTask?: boolean }): TodoState {
	const old = prev?.items.length && !todoSummary(prev).all ? prev : null;
	// P2-2: 계획 재편으로 빠진 단계는 removed 가 아니라 planHistory 에 남긴다
	const o2 = { ...(opts || {}), replan: true } as { sameTask?: boolean; replan?: boolean };
	const key = textKey;
	const doneOld = new Set((old?.items || []).filter((it) => it.level === 0 && it.status === "done").map((it) => key(it.text)));
	const lines: TodoLine[] = [];
	let first: TodoLine[] | null = null; // 남은 첫 단계와 그 하위 작업
	steps.forEach((s, i) => {
		const marked = s.endsWith(DONE_TAIL);
		const text = marked ? s.slice(0, -DONE_TAIL.length) : s;
		const top: TodoLine = { level: 0, text, status: marked || doneOld.has(key(text)) ? "done" : "todo" };
		const sub = (kids[i] || []).map((k) => ({ ...k, status: top.status === "done" ? ("done" as const) : k.status }));
		lines.push(top, ...sub);
		if (!first && top.status !== "done") first = [top, ...sub];
	});
	// 남은 첫 단계가 하는 중 (하위 작업이 있으면 그 가운데 남은 첫 것도)
	if (first) {
		const [top, ...sub] = first as TodoLine[];
		top.status = "doing";
		const s0 = sub.find((x) => x.status !== "done");
		if (s0) s0.status = "doing";
	}
	return mergeTodo(old, lines, now, { ...meta, source: "plan" }, o2);
}
/** "[N단계 완료]": 맨 위 단계 N (과 그 하위 단계)을 끝내고 다음 단계를 하는 중으로. 바뀌었으면 true */
export function stepDone(s: TodoState, n: number, now: number): boolean {
	const tops = s.items.flatMap((it, i) => (it.level === 0 ? [i] : []));
	const i = tops[n - 1];
	if (i === undefined || s.items[i].status === "done") return false;
	const end = i + 1 + s.items.slice(i + 1).findIndex((it) => it.level === 0);
	for (let j = i; j < (end > i ? end : s.items.length); j++) if (s.items[j].status !== "done") endTodo(s.items[j], now, s.updated);
	const next = s.items[tops[n]];
	if (next && next.status === "todo") {
		// 다음 단계가 하는 중 (하위 작업이 있으면 그 가운데 남은 첫 맨 아래 단계가 하는 중: 위 단계는 rollUp 이 따라감)
		let j = tops[n];
		while (hasKids(s.items, j) && j + 1 < s.items.length) {
			let k = j + 1;
			while (k < s.items.length && s.items[k].level > s.items[j].level && (s.items[k].level !== s.items[j].level + 1 || s.items[k].status === "done")) k++;
			if (k >= s.items.length || s.items[k].level <= s.items[j].level) break;
			j = k;
		}
		if (!hasKids(s.items, j) && s.items[j].status === "todo") [s.items[j].status, s.items[j].started] = ["doing", now];
	}
	rollUp(s.items);
	[s.updated, s.updates, s.stopped] = [now, s.updates + 1, null];
	return true;
}
export function todoSummary(s: TodoState | null, show = (it: TodoItem) => it.text) {
	const items = s?.items || [];
	const no = todoNumbers(items);
	const leaves = items.flatMap((it, i) => (hasKids(items, i) ? [] : [[it, no[i]] as const]));
	const done = leaves.filter(([it]) => it.status === "done").length;
	const cur = leaves.find(([it]) => it.status === "doing");
	const starts = items.map((it) => it.started).filter((x): x is number => x !== null);
	const all = leaves.length > 0 && done === leaves.length;
	return {
		total: leaves.length,
		done,
		pct: leaves.length ? Math.round((done * 100) / leaves.length) : 0,
		current: cur ? `${cur[1]} ${show(cur[0])}` : "",
		all,
		started: starts.length ? Math.min(...starts) : null,
		ended: all ? Math.max(...items.map((it) => it.ended ?? 0)) : null,
	};
}
/** 입력창 위 목록 (한 글로: pi 화면은 항목 10개까지만 보여 줌). 승인한 계획은 예전 모양 그대로 */
export function todoWidget(s: TodoState & { no?: number }): string {
	// 라벨·진행 메모는 여기서 보일 때만 뺀다 (저장한 글은 그대로, 작업판에는 전체 글). 승인한 계획의 글은 빼지 않음
	const tidy = s.source !== "plan" && userConfig().todo_title_sanitize !== false;
	const shown = (it: TodoItem) => it.title || (tidy && sanitizeTodoItem(it.text, s.request).text) || it.text;
	const sum = todoSummary(s, shown);
	const no = todoNumbers(s.items);
	const mark = (it: TodoItem) => (it.status === "done" ? "x" : it.status === "doing" ? "~" : " ");
	const stop = !sum.all && s.stopped ? " · 요청 끝 (남은 단계 있음)" : "";
	const task = s.no ? ` · 작업 #${s.no}` : "";
	const gate = (s as Task).gate;
	const gateText = gate ? ` · ${gate.state === "wait" ? "리뷰 대기" : gate.state === "fix" ? "리뷰에서 고칠 것" : "리뷰 통과"} (${gate.step}단계${gate.by ? ` · ${gate.by}` : ""})` : "";
	// P0-3: 끝나지 않은 목록이면 항상 지금 하는 단계를 헤더에 표시 (소스 todo/plan 공통)
	const curText = !sum.all && sum.current ? ` · 진행 중: ${cut(sum.current, 28)}` : "";
	const head =
		s.source === "plan"
			? `── 계획 진행 ${sum.done}/${sum.total}${gateText}${rangeLabel(s as Task)}${removedLabel(s)}${planHistoryLabel(s)}${sum.all && !gate ? " · 모두 완료 (다음 요청 때 닫힘)" : stop}${curText}${task} · 작업판: /todo open ──`
			: `── 할 일 ${sum.done}/${sum.total} (${sum.pct}%)${removedLabel(s)}${planHistoryLabel(s)}${sum.all ? " · 모두 끝남 (다음 요청 때 닫힘)" : stop}${curText}${task} · 작업판: /todo open ──`;
	// 12줄이 넘으면 맨 위 단계와 지금 단계(하는 중, 없으면 남은 첫 단계)의 하위 단계만 (다른 단계는 하위 단계 수만). 2026-11-05 실제 Copilot: 5단계 + 하위 22개
	let show = s.items.map((it, i) => i);
	const kidsOf = (i: number) => {
		const out: number[] = [];
		for (let j = i + 1; j < s.items.length && s.items[j].level > s.items[i].level; j++) out.push(j);
		return out;
	};
	const leafDone = (ks: number[]) => [ks.filter((j) => !hasKids(s.items, j)).length, ks.filter((j) => !hasKids(s.items, j) && s.items[j].status === "done").length];
	let folded = new Set<number>();
	if (show.length > 12) {
		const tops = show.filter((i) => s.items[i].level === 0);
		const now = tops.find((i) => s.items[i].status === "doing") ?? tops.find((i) => s.items[i].status !== "done");
		const open = new Set(now === undefined ? [] : kidsOf(now));
		show = show.filter((i) => s.items[i].level === 0 || open.has(i));
		folded = new Set(tops.filter((i) => i !== now && hasKids(s.items, i)));
	}
	const lines = show.map((i) => {
		const it = s.items[i];
		const [n, d] = folded.has(i) ? leafDone(kidsOf(i)) : [0, 0];
		return `${"   ".repeat(it.level)} [${mark(it)}] ${no[i]}${s.source === "plan" && it.level === 0 ? "." : ""} ${shown(it)}${n ? ` (하위 ${d}/${n})` : ""}`;
	});
	return [head, ...lines.slice(0, 12), ...(lines.length > 12 ? [`     … 외 ${lines.length - 12}개`] : [])].join("\n");
}

const agentDirOf = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const todoDir = () => join(agentDirOf(), "todo");
/** 경로 정규화: 역슬래시→슬래시, 끝 슬래시 제거(루트는 '/' 유지) */
const normCwd = (cwd: string) => String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "") || "/";
/** Linux 절대 경로인지 (정규화 뒤). UNC(\/\/서버/...)나 Windows 드라이브 형식은 아님 */
const isLinuxAbs = (p: string) => p.startsWith("/") && !p.startsWith("//") && !/^[A-Za-z]:\//.test(p);
/** 같은 작업 폴더인지. 둘 다 Linux 절대 경로이고 같으면 remote 값이 달라도 같음. Windows 경로는 지금처럼 remote 도 같아야 함 */
export function sameWhere(a: { cwd: string; remote: boolean }, b: { cwd: string; remote: boolean }): boolean {
	const na = normCwd(a.cwd), nb = normCwd(b.cwd);
	const samePath = na === nb;
	return isLinuxAbs(na) && isLinuxAbs(nb) ? samePath : samePath && a.remote === b.remote;
}
/** 프로젝트마다 파일 이름: 작업 폴더의 끝 두 이름 + 경로의 짧은 해시 (이름이 같은 다른 폴더와 섞이지 않게). 노트북 폴더는 nb-
 *  (예전 프로젝트별 목록 파일 이름과 한 pi 안의 위치 바뀜 판정에만 씀. 작업판의 같은 위치 판정은 sameWhere. 파일 이름이 바뀌지 않게 그대로 둠) */
export function todoKey(cwd: string, remote: boolean): string {
	const p = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
	const ci = !remote && process.platform === "win32";
	const id = (remote ? "nb:" : "pc:") + (ci ? p.toLowerCase() : p);
	const name =
		p
			.split("/")
			.filter((x) => x && !/^[A-Za-z]:$/.test(x))
			.slice(-2)
			.join("-")
			.replace(/[^\p{L}\p{N}._-]+/gu, "_")
			.slice(0, 60) || "home";
	return `${remote ? "nb-" : ""}${name}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}
/** 지금 작업 위치와 프로젝트 표시 (브리지 jupyter 와 API 키트는 같은 노트북 폴더면 둘 다 remote=true, "노트북 …") */
export function todoWhere(w: WorkDir = workDir()) {
	const raw = String(w.cwd || process.cwd());
	const notebook = notebookMode(w);
	const cwd = notebook ? normCwd(raw) : raw;
	const name = normCwd(raw).split("/").filter(Boolean).slice(-2).join("/") || cwd;
	return { cwd, remote: notebook, key: todoKey(cwd, notebook), project: `${notebook ? "노트북 " : ""}${name}` };
}
const safeJson = (x: unknown) => JSON.stringify(x).replace(/</g, "\\u003c");

// ── 작업판 (2026-11-04 사용자: 할 일 목록이 작업 하나에만 쓰여, 급한 일로 바꾸고 나면 하던 일을 잊음) ──
//  모든 프로젝트의 작업을 ~/.pi/agent/todo/board.json 하나에 둔다. 작업마다 번호(#N)와 상태:
//  doing(하는 중) · paused(쉬는 중: 다른 작업으로 바꿈) · done(완료: 모든 단계가 끝남, 또는 /todo 완료 N) · dropped(폐기: /todo 폐기 N).
//  입력창 위에는 이 pi 의 지금 작업만, 브라우저(board.html)에는 진행·완료 탭. pi 를 여럿 켜도 되게 고칠 때마다 파일을 새로 읽어 고친 뒤 쓴다
export type TaskState = "doing" | "paused" | "done" | "dropped";
// alias: 승인한 계획에 맞춰 받은 모델의 단계 글 (모델은 제 글로 다시 보냄. 새 요청 뒤에도 이 글과 겹치면 같은 계획으로 봄),
//  lastTop: 마지막으로 맞춰 받은 모델의 맨 위 단계 글 (계획의 단계 차례대로)
// holder: 대기를 건 쪽 (단계를 끝낸 키트, "api"·"pc"). 막기·안내는 그 pi 에서만 (같은 작업판을 보는 리뷰하는 pi 는 막지 않음)
export type ReviewGate = { step: number; state: "wait" | "ok" | "fix"; at: number; by?: string; note?: string; holder?: string };
/** 이 pi 의 키트 ("api": 노트북의 API 키트, "pc": 업무 PC 키트). 리뷰 관문의 holder */
export const kitKind = () => (onNotebook() ? "api" : "pc");
export type Task = TodoState & {
	id: string;
	no: number;
	state: TaskState;
	closed: number | null;
	manual?: boolean;
	/** 이 작업을 진행한 세션 id (P1-3 후속 수정 라운드 병합용. 예전 작업판에는 없음) */
	sessionId?: string;
	/** 같은 작업의 수정 라운드 수 (P1-3) */
	rounds?: number;
	/** 이 pi 의 키트 ("api": 노트북의 API 키트, "pc": 업무 PC 키트). 리뷰 관문의 holder */
	/** 자동 보관(pruneBoard)으로 이관된 작업 (P2-1) */
	autoPruned?: boolean;
	/** 마지막으로 이 작업을 진행한 키트 (api/pc). 예전 작업판에는 없을 수 있음. */
	by?: "api" | "pc";
	alias?: string[];
	lastTop?: string[];
	/** 계획 단계 리뷰 관문. 예전 작업판에는 없으며 그대로 읽을 수 있다. */
	gate?: ReviewGate;
	range?: { from: number; to: number; at: number };
};
// 같은 단계인지 볼 때의 글: 진행 표시는 빼고 봄 (전에 '(끝남)' 이 글에 들어간 채 저장된 작업도 같은 작업으로)
export const textKey = (t: string) => stripMarks(t).replace(/\s+/g, " ").trim().toLowerCase();
/** 목록의 단계 가운데 작업의 단계 글이나 alias 와 같은 것이 있는지 (P1-1: id 도 함께 봄) */
export const overlapsTask = (t: Task, lines: { text: string; id?: string }[]) => {
	const known = new Set([...t.items.map((it) => textKey(it.text)), ...(t.alias || [])]);
	const knownIds = new Set(t.items.map((it) => it.id).filter(Boolean) as string[]);
	return lines.some((l) => (!!l.id && knownIds.has(l.id)) || known.has(textKey(l.text)));
};
/** 새 목록이 이 작업의 남은(끝나지 않은) 맨 위 단계를 반 넘게 담는지 (같은 작업을 이어 가는 목록인지).
 *  2026-11-04 실제 Copilot: 급한 일의 목록에 앞 작업의 끝난 단계 하나를 넣어 보내, 겹친다고 같은 작업으로 보면 앞 작업의 목록이 급한 일로 바뀜 */
export function keepsTask(t: Task, lines: { text: string; id?: string }[]): boolean {
	const keys = new Set(lines.map((l) => textKey(l.text)));
	const lineIds = new Set(lines.map((l) => l.id).filter(Boolean) as string[]);
	const tops = t.items.flatMap((it, i) => (it.level === 0 ? [it] : []));
	const open = tops.map((it, k) => ({ it, k })).filter((x) => x.it.status !== "done");
	if (!open.length) return true;
	const hit = open.filter(({ it, k }) => (!!it.id && lineIds.has(it.id)) || keys.has(textKey(it.text)) || (!!t.lastTop?.[k] && keys.has(t.lastTop[k]))).length;
	return hit * 2 >= open.length;
}
export type Board = { v: 2; next: number; updated: number; tasks: Task[]; imported?: string[] };
export const BOARD_KEEP = 200; // 끝난(완료·폐기) 작업은 최근 것만 남김
export const boardFile = (name = "board.json") => join(todoDir(), name);
/** 현재 실행 위치의 작업판. 브리지 jupyter는 노트북 홈, API 키트와 PC는 그 실행 환경의 agentDir. */
export const boardPath = (wd: WorkDir = workDir(), name = "board.json") =>
	wd.remote ? `${notebookHome(wd)}/.pi/agent/todo/${name}` : boardFile(name);
export const emptyBoard = (): Board => ({ v: 2, next: 1, updated: 0, tasks: [] });
const isBoard = (b: any): b is Board => !!b && b.v === 2 && Array.isArray(b.tasks) && typeof b.next === "number";
export const isOpen = (t: Task) => t.state === "doing" || t.state === "paused";
/** 모든 단계가 끝나면 완료 (완료 탭으로) */
export function finishIfDone(t: Task, now: number) {
	if (isOpen(t) && t.items.length && todoSummary(t).all && !t.gate && !t.range) [t.state, t.closed, t.stopped] = ["done", now, null];
}
const topIndexes = (t: { items: TodoItem[] }) => t.items.flatMap((it, i) => (it.level === 0 ? [i] : []));
export const gateStepText = (t: Task, step = t.gate?.step || 0) => {
	const i = topIndexes(t)[step - 1];
	return i === undefined ? "" : t.items[i].text;
};
/** 범위는 /todo 명령의 첫 낱말에서만 읽는다. */
export function resumeRange(t: Task, text: string): { extra: string; range?: Task["range"]; error?: string } {
	const [word = "", ...rest] = text.trim().split(/\s+/);
	const m = word.match(/^(?:(\d+)(?:[-~](\d+))?(?:단계)?|(\d+)단계까지|~(\d+))$/);
	if (!m) return { extra: text };
	const tops = topIndexes(t);
	const until = m[3] || m[4];
	const from = until ? tops.findIndex(i => t.items[i].status !== "done") + 1 : Number(m[1]);
	const to = Number(until || m[2] || m[1]);
	const error = t.source !== "plan" ? "단계 범위는 계획 작업에만 지정할 수 있습니다" :
		!from || from > to || to > tops.length ? "없는 단계 번호이거나 잘못된 범위입니다" :
		tops.slice(from - 1, to).every(i => t.items[i].status === "done") ? "이미 끝난 범위입니다" : "";
	return { extra: rest.join(" "), ...(error ? { error } : { range: { from, to, at: Date.now() } }) };
}
function preserveOutsideRange(t: Task, before: TodoItem[]) {
	if (!t.range) return;
	let n = 0;
	for (let i = 0; i < t.items.length; i++) {
		if (t.items[i].level === 0) n++;
		if (n < t.range.from || n > t.range.to) t.items[i] = { ...before[i] };
	}
}
export const rangeLabel = (t: Task) => t.range ? ` · 범위 ${t.range.from}~${t.range.to}단계` : "";
const gateAt = (t: Task, n: number, enabled: boolean) => t.source === "plan" && (t.range ? n === t.range.to || topIndexes(t).slice(t.range.from - 1, t.range.to).every(i => t.items[i].status === "done") : enabled);
/** N단계 뒤를 다시 열고 리뷰 대기로 둔다. 모델이 여러 단계를 한꺼번에 [x]로 보내도 N+1 이후는 끝난 것으로 받지 않는다. */
export function waitReviewGate(t: Task, step: number, now: number, holder = kitKind()): boolean {
	if (t.source !== "plan" || step < 1) return false;
	const tops = topIndexes(t);
	if (tops[step - 1] === undefined) return false;
	for (let n = step; !t.range && n < tops.length; n++) {
		const from = tops[n];
		const to = tops[n + 1] ?? t.items.length;
		for (let i = from; i < to; i++) [t.items[i].status, t.items[i].started, t.items[i].ended] = ["todo", null, null];
	}
	t.gate = { step, state: "wait", at: now, holder };
	[t.state, t.closed, t.stopped, t.updated] = ["doing", null, null, now];
	return true;
}
/** 리뷰 통과 뒤 다음 단계를 시작한다. 마지막 단계는 다음 요청에 커밋 안내를 붙일 때 닫는다. */
export function passReviewGate(t: Task, now: number, by?: string): boolean {
	if (!t.gate || (t.gate.state !== "wait" && t.gate.state !== "fix")) return false;
	const step = t.gate.step;
	delete t.range;
	t.gate = { step, state: "ok", at: now, ...(t.gate.holder ? { holder: t.gate.holder } : {}), ...(by ? { by } : {}) };
	const next = topIndexes(t)[step];
	if (next !== undefined && t.items[next].status === "todo") {
		let i = next;
		while (hasKids(t.items, i)) i++;
		[t.items[i].status, t.items[i].started] = ["doing", now];
		rollUp(t.items);
	}
	t.updated = now;
	return true;
}
/** 리뷰에서 고칠 것: 그 단계를 다시 '하는 중' 으로 (첫 하위 단계를 하는 중으로, 다른 하위 단계의 진행은 그대로).
 *  끝난 표시가 남아 있으면 모델이 고치기 전에 같은 목록을 다시 보내기만 해도 바로 리뷰 대기로 돌아가 쓰기가 막힘 */
export function reopenStep(t: Task, step: number, now: number): boolean {
	const from = topIndexes(t)[step - 1];
	if (from === undefined) return false;
	let i = from;
	while (hasKids(t.items, i)) i++;
	[t.items[i].status, t.items[i].ended] = ["doing", null];
	t.items[i].started ||= now;
	rollUp(t.items);
	t.updated = now;
	return true;
}
/** 새 작업 (#번호는 작업판 안에서 하나씩 늘어남). 만든 키트를 by 에 적는다 */
export function addTask(b: Board, s: TodoState, now: number): Task {
	const t: Task = { ...s, id: `${now.toString(36)}-${b.next}`, no: b.next++, state: "doing", closed: null, by: kitKind() };
	finishIfDone(t, now);
	b.tasks.push(t);
	return t;
}
/** 같은 작업의 목록을 바꿈 (번호·상태·by 는 그대로. 단계가 다시 열리면 저절로 완료된 작업은 다시 진행) */
export function putTask(t: Task, s: TodoState, now: number) {
	const removed = s.removed?.length ? s.removed : t.removed;
	const keep = { id: t.id, no: t.no, state: t.state, closed: t.closed, by: t.by, ...(removed?.length ? { removed: removed.slice(-REMOVED_MAX) } : {}), ...(s.planHistory?.length ? { planHistory: s.planHistory.slice(-PLAN_HISTORY_MAX) } : t.planHistory?.length ? { planHistory: t.planHistory.slice(-PLAN_HISTORY_MAX) } : {}) };
	Object.assign(t, s, keep);
	if (t.state === "done" && !t.manual && !todoSummary(t).all) [t.state, t.closed] = ["doing", null];
	finishIfDone(t, now);
}
export function pruneBoard(b: Board, now?: number, cfg?: any): Task[] {
	// 레거시 단일 인자 호출(test_modes ): BOARD_KEEP 개수만 (설정·일수·paused 적용 안 함)
	if (now === undefined) {
		const closed = b.tasks.filter((t) => !isOpen(t)).sort((x, y) => (y.closed ?? 0) - (x.closed ?? 0));
		const drop = new Set(closed.slice(BOARD_KEEP).map((t) => t.id));
		if (drop.size) b.tasks = b.tasks.filter((t) => !drop.has(t.id));
		return [];
	}
	const keepDays = Number.isInteger(cfg?.board_keep_days) && cfg.board_keep_days > 0 ? cfg.board_keep_days : 0; // 설정 없으면 기간 이관 없음(레거시)
	const staleDays = Number.isInteger(cfg?.board_paused_stale_days) ? cfg.board_paused_stale_days : 0;
	const keepN = Number.isInteger(cfg?.board_keep) && cfg.board_keep > 0 ? cfg.board_keep : BOARD_KEEP;
	// 1) 쉬는 중이 오래 된 작업은 즉시 dropped 로 옮겨 바로 이관
	if (staleDays > 0) for (const t of b.tasks) {
		if (t.state === "paused" && now - t.updated >= staleDays * 86_400_000) [t.state, t.closed, t.autoPruned] = ["dropped", now, true];
	}
	// 2) 닫힌 작업 중 기간·개수를 넘긴 것을 이관 대상으로 분리 (autoPruned 는 전이 직후 즉시 이관 — keepDays 를 더 기다리지 않음, P2-1)
	const closed = b.tasks.filter((t) => !isOpen(t)).sort((x, y) => (y.closed ?? y.updated) - (x.closed ?? x.updated));
	const move = closed.filter((t, i) => !!t.autoPruned || (keepDays > 0 && now - (t.closed ?? t.updated) >= keepDays * 86_400_000) || i >= keepN);
	if (move.length) b.tasks = b.tasks.filter((t) => !move.includes(t));
	return move;
}
function writeAtomic(file: string, text: string) {
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, text);
	try {
		renameSync(tmp, file);
	} catch {
		writeFileSync(file, text); // 다른 프로그램이 잡고 있으면 그냥 덮어씀
	}
}
let boardCache: { at: number; size: number; b: Board } | null = null;
/** 작업판 읽기 (파일이 바뀌지 않았으면 앞서 읽은 것. 고칠 때는 editBoard) */
export function loadBoard(): Board {
	try {
		const st = statSync(boardFile());
		if (boardCache && boardCache.at === st.mtimeMs && boardCache.size === st.size) return boardCache.b;
		const b = JSON.parse(readFileSync(boardFile(), "utf8"));
		if (isBoard(b)) {
			boardCache = { at: st.mtimeMs, size: st.size, b };
			return b;
		}
	} catch {}
	return emptyBoard();
}
/** 작업판 파일 셋 (상태 board.json, 브라우저가 다시 읽는 board.data.js, 여는 board.html). 여는 파일의 경로를 돌려준다.
 *  P2-1: 이관 대상이 있을 때만 board-archive.json 을 읽고 id 기준 dedup 후 함께 쓴다 */
// P2-1: 아카이브는 최신 것부터 최대 2000 건만 남긴다 (초과분은 맨 앞=가장 오래된 것부터 버려짐)
function mergeArchive(existing: Task[], moved: Task[]): Task[] {
	const newIds = new Set(moved.map((t) => t.id));
	const all = [...existing.filter((x) => !newIds.has(x.id)), ...moved];
	if (all.length > 2000) console.error(`[modes] board-archive: ${all.length}건 중 오래된 ${all.length - 2000}건을 잘라냄 (상한 2000)`);
	return all.slice(-2000);
}
/** 보관 파일 읽기. 파싱 실패(손상)나 tasks 가 배열이 아니면 손상으로 보고 원본을 board-archive.json.bad-<시각> 으로 옮긴다. 원본을 옮기지 못하면 null (call 가 덮어쓰면 유실하므로 쓰지 말 것) */
function readArchiveLocal(): Task[] | null {
	const f = boardFile("board-archive.json");
	try {
		const x = JSON.parse(readFileSync(f, "utf8"));
		if (!Array.isArray(x?.tasks)) throw new Error("보관 파일 모양이 아님 (tasks 가 배열 아님)");
		return x.tasks;
	} catch (e) {
		try {
			if (existsSync(f)) {
				renameSync(f, `${f}.bad-${Date.now()}`);
				console.error(`[modes] board-archive.json 손상, 원본을 ${f}.bad-<시각> 으로 남기고 빈 목록으로 이어갑니다: ${(e as Error).message}`);
			}
			return [];
		} catch (e2) {
			// 이름을 바꾸지 못하면 아래 덮어쓰기가 원본을 삼킨다. 쓰지 말고 null 을 돌려 유실을 막는다
			console.error(`[modes] board-archive.json 손상 원본을 남기지 못해 기존 파일을 보존합니다 (${f} → .bad-<시각>): ${(e as Error).message} / ${(e2 as Error).message}`);
			return null;
		}
	}
}
/** 이관된 작업을 로컬 아카이브(board-archive.json)에 id 기준 dedup 후 기록 (P2-1). 기존 보관이 손상됐고 옮겨 둘 수도 없으면(=null) 덮어쓰지 않고 false (call 가 board 를 함께 쓰면 안 됨) */
export function writeArchiveLocal(moved: Task[]): boolean {
	if (!moved.length) return true;
	const existing = readArchiveLocal();
	if (existing === null) {
		console.error(`[modes] board-archive.json 을 읽고 옮겨 둘 수 없어 기존 파일을 그대로 둡니다 (이번 이관 ${moved.length}건은 기록되지 않음)`);
		return false;
	}
	writeAtomic(boardFile("board-archive.json"), `${JSON.stringify({ v: 2, tasks: mergeArchive(existing, moved) }, null, 1)}\n`);
	return true;
}
/** 원격(노트북) 보관 파일 읽기. 없는 것(ENOENT)만 빈 목록으로 잇고, 손상(파싱·모양)은 덮어쓰기 전에 원본을 board-archive.json.bad-<시각> 으로 남긴다.
 *  그 밖의 오류(중계 연결 등)는 삼키지 않고 올려 새 보관으로 기존 보관을 덮어쓰지 않게 막는다 (P2-1 유실 방지) */
async function readArchiveRemote(wd: WorkDir, now = Date.now()): Promise<Task[]> {
	const f = boardPath(wd, "board-archive.json");
	let raw: Buffer | null;
	try {
		raw = await readTarget({ abs: f, remote: true });
	} catch (e) {
		if ((e as any)?.code === "ENOENT") return [];
		throw e;
	}
	if (!raw) return [];
	try {
		const x = JSON.parse(raw.toString("utf8"));
		if (!Array.isArray(x?.tasks)) throw new Error("보관 파일 모양이 아님");
		return x.tasks;
	} catch (e) {
		// 원본을 먼저 옆으로 옮긴 뒤(가능하면 사본) 빈 목록으로 이어간다. 남기지 못하면 덮어쓰지 않는다
		const r = await runHere(`mv -- ${shq(f)} ${shq(`${f}.bad-${now}`)}`, wd, 10000);
		if (r.code !== 0) throw new Error(`손상된 노트북 보관 파일을 남기지 못했습니다 (덮어쓰지 않음): ${r.out.slice(-200)}`);
		console.error(`[modes] 원격 board-archive.json 손상, 원본을 ${f}.bad-${now} 으로 남기고 빈 목록으로 이어갑니다: ${(e as Error).message}`);
		return [];
	}
}
/** 이관된 작업을 작업판과 같은 곳의 board-archive.json 에 id 기준 dedup 후 기록 (P2-1). 원격 작업판이면 원격 폴더에 쓴다. 기록하지 못하면 예외 (부른 쪽이 작업판에서 지우지 않게) */
export async function writeArchive(moved: Task[], wd: WorkDir = workDir()) {
	if (!moved.length) return;
	if (!wd.remote) {
		if (!writeArchiveLocal(moved)) throw new Error(`board-archive.json 이 손상됐어 작업 ${moved.length}건을 옮겨 담지 못했습니다`);
		return;
	}
	const existing = await readArchiveRemote(wd);
	await writeTarget({ abs: boardPath(wd, "board-archive.json"), remote: true }, Buffer.from(`${JSON.stringify({ v: 2, tasks: mergeArchive(existing, moved) }, null, 1)}\n`, "utf8"));
}
export function saveBoard(b: Board, now = Date.now()): string {
	if (process.env.PI_SUBAGENT === "1") return "";
	// /todo prune 은 b.keepDays=0 을 달고 editBoardHere 를 부른다: 이 표시가 있으면 자동 prune 기준을 끄고,
	//  fn 이 수동 기준 pruneBoard 로 옮긴 작업은 saveBoard 에서 유실되지 않게 여기서 다시 아카이브에 기록한다 (P2-1).
	//  표시는 읽은 뒤 지운다 — board.json 에 영구 저장되면 이후 자동 prune 이 계속 꺼진다
	const manual = (b as any).keepDays === 0;
	if (manual) delete (b as any).keepDays;
	const moved = pruneBoard(b, now, manual ? {} : userConfig());
	// 아카이브에 옮겨 담은 뒤에 board 를 쓴다. 보관이 손상됐고 옮겨 둘 수도 없으면(board.json 까지 씌어 작업이 완전히 사라짐) 쓰지 않고 막는다
	if (moved.length && !writeArchiveLocal(moved)) throw new Error(`board-archive.json 이 손상됐어 작업 ${moved.length}건을 옮겨 담지 못했습니다 (board.json 을 덮어쓰지 않음)`);
	b.updated = now;
	mkdirSync(todoDir(), { recursive: true });
	writeAtomic(boardFile(), `${JSON.stringify(b, null, 1)}\n`);
	writeAtomic(boardFile("board.data.js"), boardDataJs(b));
	writeAtomic(boardFile("board.html"), boardHtml(b, "board.data.js"));
	try {
		const st = statSync(boardFile());
		boardCache = { at: st.mtimeMs, size: st.size, b };
	} catch {}
	return boardFile("board.html");
}
/** 작업판 고치기: 파일을 새로 읽고(다른 pi 가 고쳤을 수 있음) fn 으로 고친 뒤 씀. fn 이 false 를 돌려주면 쓰지 않음.
 *  깨진 파일은 덮어쓰지 않고 board.json.bad-<시각> 으로 옆에 둠 */
export function editBoard(fn: (b: Board) => boolean | void, now = Date.now()): Board {
	const f = boardFile();
	let b = emptyBoard();
	if (existsSync(f)) {
		try {
			const x = JSON.parse(readFileSync(f, "utf8"));
			if (!isBoard(x)) throw new Error("작업판 모양이 아님");
			b = x;
		} catch {
			try {
				renameSync(f, `${f}.bad-${now}`);
			} catch {}
		}
	}
	if (fn(b) === false) return b;
	saveBoard(b, now);
	return b;
}
const remoteBoards = new Map<string, Board>();
const activeBoard = () => workDir().remote ? remoteBoards.get(boardPath()) || emptyBoard() : loadBoard();
/** 원격 작업판 읽기. 바꿀 때는 editBoardHere가 반드시 다시 읽는다. */
export async function loadBoardHere(wd: WorkDir = workDir()): Promise<Board> {
	if (!wd.remote) return loadBoard();
	const f = boardPath(wd);
	try {
		const raw = await readTarget({ abs: f, remote: true });
		const b = raw ? JSON.parse(raw.toString("utf8")) : emptyBoard();
		if (!isBoard(b)) throw new Error("작업판 모양이 아님");
		remoteBoards.set(f, b);
		return b;
	} catch (e) {
		if (e instanceof SyntaxError || (e as Error).message === "작업판 모양이 아님") return emptyBoard();
		throw e;
	}
}
/** 원격 파일 셋: 내용을 노트북의 임시 파일로 올린 뒤 명령 한 번으로 임시 파일+rename. 탭이 끊기면 PC 작업판으로 바꾸지 않고 오류를 올린다. */
export async function saveBoardHere(b: Board, now = Date.now(), wd: WorkDir = workDir()): Promise<string> {
	if (process.env.PI_SUBAGENT === "1") return "";
	if (!wd.remote) return saveBoard(b, now);
	const manual = (b as any).keepDays === 0; // 수동 prune(prune 명령) 표시 — 지운 뒤 저장하므로 board.json 에 남지 않음
	if (manual) delete (b as any).keepDays;
	const moved = pruneBoard(b, now, manual ? {} : userConfig());
	b.updated = now;
	// P2-1: 이관 대상이 있을 때만 원격 아카이브를 읽어 id 기준 dedup 후 함께 원자 교체한다. 손상되면 원본을 .bad-<시각> 으로 남긴다.
	//  아카이브를 맨 먼저 교체한다 — 뒤(board.json) 교체에서 실패해도 board 에서 지운 작업이 archive 에 없어 유실되지 않음
	const archive = moved.length ? `${JSON.stringify({ v: 2, tasks: mergeArchive(await readArchiveRemote(wd, now), moved) }, null, 1)}\n` : null;
	const files: Record<string, string> = {};
	if (archive) files["board-archive.json"] = archive;
	files["board.json"] = `${JSON.stringify(b, null, 1)}\n`;
	files["board.data.js"] = boardDataJs(b);
	files["board.html"] = boardHtml(b, "board.data.js");
	// 폴더와 올린 파일은 보이는 인자로 (경로를 바꿔 실행하는 시험용 노트북에서도 같게). 작업판이 커져도 명령은 짧음
	const dir = boardPath(wd, "").replace(/\/+$/, "");
	const up = nbUpload(wd);
	await writeTarget({ abs: up, remote: true }, Buffer.from(JSON.stringify(files), "utf8"));
	const py = "import json,os,sys; d,u=sys.argv[1],sys.argv[2]; fs=json.load(open(u,encoding='utf-8')); os.makedirs(d,exist_ok=True); " +
		"[(open(os.path.join(d,n)+'.pi-tmp','w',encoding='utf-8').write(s),os.replace(os.path.join(d,n)+'.pi-tmp',os.path.join(d,n))) for n,s in fs.items()]; os.remove(u)";
	const r = await runHere(`${NB_PY} -c ${shq(py)} ${shq(dir)} ${shq(up)}`, wd, 30000);
	if (r.code !== 0) {
		await removeTarget({ abs: up, remote: true }).catch(() => {});
		throw new Error(`노트북 작업판을 쓰지 못했습니다: ${r.out.slice(-300)}`);
	}
	remoteBoards.set(boardPath(wd), b);
	return boardPath(wd, "board.html");
}
export async function editBoardHere(fn: (b: Board) => boolean | void | Promise<boolean | void>, now = Date.now(), wd: WorkDir = workDir()): Promise<Board> {
	if (!wd.remote) {
		let out = emptyBoard();
		editBoard((b) => { out = b; return false; }, now); // 고치기 직전의 파일을 새로 읽음
		if (await fn(out) !== false) saveBoard(out, now);
		return out;
	}
	let b = emptyBoard();
	const raw = await readTarget({ abs: boardPath(wd), remote: true }); // 고칠 때마다 새로 읽음
	if (raw) {
		try {
			const x = JSON.parse(raw.toString("utf8"));
			if (!isBoard(x)) throw new Error("작업판 모양이 아님");
			b = x;
		} catch {
			const r = await runHere(`mv -- ${shq(boardPath(wd))} ${shq(`${boardPath(wd)}.bad-${now}`)}`, wd, 10000);
			if (r.code !== 0) throw new Error(`깨진 노트북 작업판을 보관하지 못했습니다: ${r.out.slice(-200)}`);
			b = emptyBoard();
		}
	}
	if (await fn(b) !== false) await saveBoardHere(b, now, wd);
	else remoteBoards.set(boardPath(wd), b);
	return b;
}
/** 노트북 작업판의 작업은 모두 노트북 작업: 예전 API 키트가 remote=false 로 남긴 작업을 브리지 jupyter 작업과 같게 (바뀌었으면 true) */
export function notebookTasks(b: Board): boolean {
	let changed = false;
	for (const t of b.tasks) {
		if (t.remote) continue;
		t.remote = true;
		if (!String(t.project || "").startsWith("노트북 ")) t.project = `노트북 ${t.project || ""}`.trim();
		changed = true;
	}
	return changed;
}
/** 예전 PC 작업판의 remote 작업을 노트북 작업판으로 한 번 옮김. 번호가 겹치면 노트북 next 번호를 새로 준다. */
export function importRemoteTasks(dst: Board, src: Board, marker = "pc-remote-v1"): string[] {
	if ((dst.imported ||= []).includes(marker)) return [];
	dst.imported.push(marker);
	dst.next = Math.max(1, dst.next || 1, ...dst.tasks.map((t) => t.no + 1));
	const used = new Set(dst.tasks.map((t) => t.no));
	const moved: string[] = [];
	for (const old of src.tasks.filter((t) => t.remote)) {
		const t = structuredClone(old);
		if (used.has(t.no)) {
			while (used.has(dst.next)) dst.next++;
			t.no = dst.next++;
		} else dst.next = Math.max(dst.next, t.no + 1);
		used.add(t.no);
		dst.tasks.push(t);
		moved.push(old.id);
	}
	return moved;
}
/** 2026-11-02.1 의 프로젝트별 목록 파일(<key>.json)에서 끝나지 않은 목록을 작업판으로 (프로젝트마다 한 번). 작업판이 바뀌면 true */
export function importLegacy(b: Board, key: string, now: number): boolean {
	if ((b.imported ||= []).includes(key)) return false;
	b.imported.push(key);
	try {
		const s = JSON.parse(readFileSync(join(todoDir(), `${key}.json`), "utf8"));
		if (s?.v === 1 && Array.isArray(s.items) && s.items.length && !todoSummary(s).all) addTask(b, s, now);
	} catch {}
	return true;
}
export async function importLegacyHere(b: Board, key: string, now: number, wd: WorkDir = workDir()): Promise<boolean> {
	if (!wd.remote) return importLegacy(b, key, now);
	if ((b.imported ||= []).includes(key)) return false;
	b.imported.push(key);
	try {
		const raw = await readTarget({ abs: `${notebookHome(wd)}/.pi/agent/todo/${key}.json`, remote: true });
		const s = raw && JSON.parse(raw.toString("utf8"));
		if (s?.v === 1 && Array.isArray(s.items) && s.items.length && !todoSummary(s).all) addTask(b, s, now);
	} catch {}
	return true;
}
// 모델에게 보여 주는 목록의 진행 표시: todo 로 보내는 모양 그대로 (전에는 글 끝에 (끝남)·(하던 중) 을 붙여 보여 주고 '같은 글로 보내라' 고 해서 그 글이 목록에 들어감)
const BOX: Record<TodoStatus, string> = { todo: "[ ]", doing: "[~]", done: "[x]" };
const BOX_NOTE = "\n[x] 는 끝난 단계, [~] 는 하던 단계입니다. ";
const boxLines = (t: { items: TodoItem[] }, max = TODO_MAX, width = 120) => {
	const no = todoNumbers(t.items);
	// P1-1: [id:...] 태그는 cut() 바깥 제목 끝에 붙여 잘림을 막고, readTodo 가 stripMarks 전에 먼저 떼어 왕복이 무오염
	return t.items.slice(0, max).map((it, i) => `${"  ".repeat(it.level)}${no[i]}. ${BOX[it.status]} ${cut(it.text, width)}${it.id ? ` [id:${it.id}]` : ""}`).join("\n");
};
const howToFix = (t: Task) => {
	const n = t.source === "plan" ? t.items.filter((it) => it.level === 0).length : 0;
	return n ? `todo 로 계획의 ${n}개 단계를 같은 차례로 보내 주세요 (또는 답에 "[N단계 완료]")` : "끝낸 단계는 [x], 지금 단계는 [~] 로 고쳐 todo 로 목록 전체를 보내 주세요";
};
/** 목록을 오래 고치지 않아 쓰기·실행을 막을 때의 까닭 */
export const todoGateText = (t: Task, tools: number) =>
	`[할 일 목록] 목록을 고친 뒤 도구를 ${tools}번 썼는데 목록이 그대로라 이 작업은 실행하지 않았습니다. ${howToFix(t)}. 같은 답에 이 작업을 다시 보내면 됩니다. ` +
	`지금 단계를 아직 하는 중이면 같은 목록을 그대로 보내도 됩니다.\n지금 목록:\n${boxLines(t, 30, 80)}`;
/** 요청이 끝났는데 마지막 작업 뒤로 목록을 고치지 않았을 때 한 번 보내는 글. 일을 더 시키지 않음 (사용자가 '1단계만' 이라고 했을 수 있음) */
export const todoBounceText = (t: Task) =>
	`[할 일 목록 확인] 요청이 끝났는데 마지막 작업 뒤로 목록이 고쳐지지 않았습니다. 지금 목록:\n${boxLines(t, 30, 80)}\n` +
	`방금까지 실제로 끝낸 단계가 있으면 ${howToFix(t)}. 남은 단계를 지금 더 하지는 말고 표시만 맞춥니다. 고칠 것이 없으면 '그대로' 라고만 답해 주세요.`;
/** /todo 이어서 N: 모델에게 보내는 글 (다른 대화였을 수 있어 처음 요청과 단계를 함께) */
export function resumeText(t: Task, extra = ""): string {
	const tops = t.items.filter((it) => it.level === 0).length;
	return (
		`[할 일 목록] 쉬던 작업 #${t.no} 을(를) 이어서 합니다${t.request ? ` (처음 요청: ${t.request})` : ""}.\n` +
		boxLines(t, TODO_MAX, t.range ? Number.MAX_SAFE_INTEGER : 120) +
		(t.range ? `\n${t.range.from}단계부터 ${t.range.to}단계까지만 하고 멈추세요 (${t.range.to}단계가 끝나면 키트가 쓰기를 막습니다).\n` : "") +
		`${BOX_NOTE}끝난 단계는 다시 하지 말고 남은 단계부터 이어서 해 주세요. 필요하면 먼저 파일을 읽어 지금 상태를 확인하세요. ` +
		(t.source === "plan"
			? `단계 하나를 마칠 때마다 답에 "[N단계 완료]" 라고 적어 주세요 (N 은 단계 번호, 모두 ${tops}단계).`
			: "진행을 고칠 때는 todo 로 이 목록을 같은 글·같은 차례로 보내세요.") +
		detailCheck(t.items, t.range) +
		(extra ? `\n\n${extra}` : "")
	);
}
// ── /planauto (2026-11-09 사용자): 진행 중·대기 중인 계획이 없으면 계획 모드로 계획부터, 있으면 그 계획으로 바꿔 진행. 갈림길마다 사용자에게 묻는다 ──
//  모드가 하나 더 있는 것이 아니라 계획·확인·자동 위에 얹는 켜기/끄기 (세울 때는 계획 모드, 진행은 승인 창에서 고른 모드. 권한 규칙은 그대로)
export type PlanAutoKind = "start" | "finished" | "stopped" | "request";
export type PlanAutoPick = { label: string; act: "continue" | "switch" | "new" | "pause" | "done" | "refine" | "plain" | "off"; task?: Task };
const PLAN_AUTO_MENU_MAX = 6; // 창에 보일 대기 계획 수 (나머지는 /todo)
/** 대기 중인 계획: 이 폴더에서 쉬는 중인, 끝나지 않은 승인 계획 (최근 것부터). '하는 중' 은 다른 pi 가 진행 중일 수 있어 넣지 않고, 할 일 목록(todo 도구)은 계획이 아니라 넣지 않음 */
export function waitingPlans(tasks: Task[], isHere: (t: Task) => boolean): Task[] {
	return tasks.filter((t) => t.source === "plan" && t.state === "paused" && t.items.length > 0 && !todoSummary(t).all && isHere(t)).sort((a, b) => b.updated - a.updated);
}
const planName = (t: Task) => {
	const s = todoSummary(t);
	return `#${t.no} ${cut(t.request || "(요청 글 없음)", 40)} (${s.done}/${s.total})`;
};
/** 갈림길에서 묻는 창의 제목과 고르기. kind: start 켤 때·/planauto <요청>, finished 계획이 끝남, stopped 남은 단계가 있는데 답이 멈춤, request 진행 중인 계획이 없는데 새 요청을 침 */
export function planAutoMenu(kind: PlanAutoKind, active: Task | null, waiting: Task[], req = ""): { title: string; picks: PlanAutoPick[] } {
	const top = waiting.slice(0, PLAN_AUTO_MENU_MAX);
	const more = waiting.length > top.length ? ` (최근 ${top.length}개만 보임, 나머지는 /todo)` : "";
	const go = (head: string): PlanAutoPick[] => top.map((t) => ({ label: `${head}: ${planName(t)}`, act: "switch", task: t }));
	const off: PlanAutoPick = { label: "끄기 (계획 자동을 끔)", act: "off" };
	if (kind === "stopped" && active)
		return {
			title: `계획 ${planName(active)} 이 끝나지 않았는데 답이 멈췄습니다. 어떻게 할까요? (모델의 말에 답하려면 Esc 뒤 입력)`,
			picks: [
				{ label: "이어서 진행", act: "continue", task: active },
				{ label: `쉬는 중으로 두기 (다시: /todo 이어서 ${active.no})`, act: "pause", task: active },
				{ label: "완료로 처리", act: "done", task: active },
				{ label: "계획 다듬기 (계획 모드로)", act: "refine", task: active },
			],
		};
	if (kind === "finished")
		return {
			title: `${active ? `${active.source === "plan" ? "계획" : "작업"} #${active.no} 이 끝났습니다. ` : ""}${top.length ? `다음 계획으로 넘어갈까요?${more}` : "새 계획을 세울까요?"}`,
			picks: [...go("다음 계획으로"), { label: "새 계획 세우기 (계획 모드로)", act: "new" }, off],
		};
	if (kind === "request")
		return {
			title: `대기 중인 계획이 ${waiting.length}개 있습니다. 이 요청을 어떻게 할까요?${more}`,
			picks: [{ label: "이 요청으로 새 계획 세우기", act: "new" }, ...go("이 요청을 덧붙여 이어서"), { label: "계획 없이 이 요청만 보내기", act: "plain" }],
		};
	const fresh: PlanAutoPick = { label: `${req ? "이 요청으로 " : ""}새 계획 세우기${active ? ` (#${active.no} 은 쉬는 중으로)` : ""}`, act: "new" };
	if (active) {
		const keep: PlanAutoPick[] = [{ label: `이어서 진행${req ? " (이 요청을 덧붙임)" : ""}`, act: "continue", task: active }, ...go(req ? "이 요청을 덧붙여 바꾸기" : "이 계획으로 바꾸기")];
		return { title: `진행 중인 계획 ${planName(active)} 이 있습니다. 어떻게 할까요?${more}`, picks: [...(req ? [fresh] : []), ...keep, ...(req ? [] : [fresh]), off] };
	}
	if (top.length) {
		const keep = go(req ? "이 요청을 덧붙여 이어서" : "이어서 진행");
		return { title: `대기 중인 계획이 ${waiting.length}개 있습니다. 어떤 것으로 할까요?${more}`, picks: [...(req ? [fresh] : []), ...keep, ...(req ? [] : [fresh]), off] };
	}
	return { title: "진행 중이거나 대기 중인 계획이 없습니다. 계획 모드로 바꿔 새 계획을 세울까요?", picks: [{ label: "계획 모드로 바꾸기", act: "new" }, off] };
}
/** pi 가 앞 대화를 요약(compaction)한 뒤 다음 요청이나 도구 결과에 붙이는 지금 작업 (2026-11-05, Claude Code 가 요약 뒤 할 일을 다시 넣는 것을 보고).
 *  요약 글에 단계가 빠지면 모델이 하던 계획을 잊거나 끝난 단계를 다시 함 */
export function compactNote(t: Task): string {
	const tops = t.items.filter((it) => it.level === 0).length;
	const what = t.source === "plan" ? "계획" : "할 일 목록";
	return (
		`[요약 뒤 알림] pi 가 앞 대화를 요약했습니다. 지금 하는 작업 #${t.no}${t.request ? ` (처음 요청: ${cut(t.request, 80)})` : ""} 의 ${what}입니다:\n` +
		boxLines(t, 40, 80) +
		`${BOX_NOTE}이 목록은 지금 상태를 알리려는 것이고, 이번에 할 범위는 아래 요청을 따르세요. 끝난 단계는 다시 하지 말고 하던 단계부터 이어 가세요. 필요하면 파일을 다시 읽어 지금 상태를 확인하세요. ` +
		(t.source === "plan" ? `단계 하나를 마칠 때마다 답에 "[N단계 완료]" 라고 적어 주세요 (모두 ${tops}단계).` : "진행을 고칠 때는 todo 로 이 목록을 같은 글·같은 차례로 보내세요.")
	);
}
export const boardDataJs = (b: Board | null) => `window.__piBoard && window.__piBoard(${safeJson(b)});\n`;
/** 브라우저로 여는 작업판: 처음 그릴 작업판을 담고, 3초마다 dataFile 을 <script> 로 다시 읽어 바뀌었으면 다시 그린다 (밖의 파일·서버를 쓰지 않음).
 *  진행·완료 탭, 프로젝트로 거르기, 작업 접기(작업마다), 단계 접기(하위 단계가 있는 단계마다), 볼 깊이. 명령은 pi 에 (단추는 명령을 복사) */
export function boardHtml(b: Board | null, dataFile: string): string {
	return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>pi 작업판</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--mute:#6b7383;--line:#e3e6eb;--todo:#9aa3b2;--doing:#2f6fde;--done:#1f9d57;--warn:#b7791f;--drop:#a05a5a}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--card:#1d2128;--fg:#e6e9ee;--mute:#98a1b1;--line:#2c323c;--todo:#6f7889;--doing:#6ea0ff;--done:#43c27f;--warn:#e0a84a;--drop:#d38b8b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 "Segoe UI","Malgun Gothic",system-ui,sans-serif}
main{max-width:1040px;margin:0 auto;padding:20px 16px 40px}h1{font-size:20px;margin:0 0 2px}h2{font-size:15px;margin:22px 0 6px}.mute{color:var(--mute)}.small{font-size:13px}
.ctl{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}.ctl button,.ctl select{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:6px;padding:3px 10px;cursor:pointer;font:inherit;font-size:13.5px}
.ctl button.on{border-color:var(--doing);color:var(--doing);font-weight:600}.tabs button{font-size:15px;padding:4px 14px}.sep{flex:1}
details.task{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:8px 0}details.task>summary{list-style:none;cursor:pointer;padding:10px 14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
details.task>summary::-webkit-details-marker{display:none}details.task>summary:before{content:"▸";color:var(--mute);width:1em}details.task[open]>summary:before{content:"▾"}
.tno{color:var(--mute);font-weight:600}.ttl{flex:1;min-width:12em;font-weight:600;overflow-wrap:anywhere}.bd{font-size:12px;border-radius:10px;padding:1px 8px;border:1px solid currentColor;white-space:nowrap}
.bd.doing{color:var(--doing)}.bd.pause{color:var(--mute)}.bd.warn{color:var(--warn)}.bd.done{color:var(--done)}.bd.drop{color:var(--drop)}
.prog{width:90px;height:8px;border-radius:4px;background:var(--line);overflow:hidden}.prog i{display:block;height:100%;background:var(--done)}.cnt,.up{font-size:12.5px;color:var(--mute);white-space:nowrap}
.body{padding:0 14px 12px 38px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:4px 16px;margin:2px 0 8px}.grid b{display:block;font-size:12px;color:var(--mute);font-weight:400}
.cmds{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px}.cmds button{font:12.5px Consolas,"D2Coding",monospace;border:1px dashed var(--line);background:transparent;color:var(--fg);border-radius:6px;padding:2px 8px;cursor:pointer}
.row{display:flex;gap:8px;align-items:baseline;padding:5px 4px;border-top:1px solid var(--line)}.fold,.fold0{width:1.3em;flex:none;border:0;background:none;color:var(--mute);cursor:pointer;padding:0;font:inherit}
.ic{width:1.2em;text-align:center;flex:none}.no{color:var(--mute);flex:none;min-width:2.6em}.tx{flex:1;min-width:0;overflow-wrap:anywhere}.tm{flex:none;text-align:right;font-size:12.5px;color:var(--mute);white-space:nowrap}
.todo .ic{color:var(--todo)}.doing .ic,.doing .tx{color:var(--doing)}.doing .tx{font-weight:600}.done .ic{color:var(--done)}.done .tx{color:var(--mute)}
.kids{font-size:12px;color:var(--mute)}.warn{color:var(--warn)}.empty{padding:20px 4px;color:var(--mute)}
.removed{margin-top:8px;border-top:1px dashed var(--line);padding-top:6px;font-size:13px;color:var(--mute)}
.removed>summary{cursor:pointer}.rlist{margin-top:4px}.rrow{display:flex;gap:8px;align-items:baseline;padding:3px 4px}
.rwhy{font-size:11.5px;border:1px solid var(--line);border-radius:6px;padding:0 5px;white-space:nowrap}
.rtx{flex:1;min-width:0;overflow-wrap:anywhere}.rtx del{color:var(--mute)}.rpath{font-size:12px;color:var(--mute)}
</style></head>
<body><main>
<h1>pi 작업판</h1><div id="sub" class="mute small"></div>
<div class="ctl"><span class="tabs"><button data-tab="open" id="t-open">진행</button> <button data-tab="closed" id="t-closed">완료</button></span><span class="sep"></span>
<select id="proj"></select><span id="lv"></span><button data-all="1">모두 펼치기</button><button data-all="0">모두 접기</button></div>
<div id="list"></div>
<div class="mute small" id="foot"></div>
</main>
<script>window.__PI_BOARD_INIT = ${safeJson(b)};</script>
<script>
(function () {
  var FILE = ${JSON.stringify(dataFile)};
  var data = window.__PI_BOARD_INIT, fails = 0, depth = 99, tab = "open", proj = "", openMap = {}, foldMap = {};
  try { depth = Number(localStorage.getItem("piBoardDepth")) || 99; tab = localStorage.getItem("piBoardTab") || "open"; proj = localStorage.getItem("piBoardProj") || "";
    openMap = JSON.parse(localStorage.getItem("piBoardOpen") || "{}") || {}; foldMap = JSON.parse(localStorage.getItem("piBoardFold") || "{}") || {}; } catch (e) {}
  function keep() { try { localStorage.setItem("piBoardDepth", depth); localStorage.setItem("piBoardTab", tab); localStorage.setItem("piBoardProj", proj);
    localStorage.setItem("piBoardOpen", JSON.stringify(openMap)); localStorage.setItem("piBoardFold", JSON.stringify(foldMap)); } catch (e) {} }
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function p2(n) { return (n < 10 ? "0" : "") + n; }
  function hms(t) { var d = new Date(t); return p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds()); }
  function when(t) { if (!t) return "—"; var d = new Date(t); return (d.toDateString() === new Date().toDateString() ? "" : (d.getMonth() + 1) + "/" + d.getDate() + " ") + hms(t); }
  function dur(ms) { var s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); s = s % 60; return h ? h + "시간 " + m + "분" : m ? m + "분 " + s + "초" : s + "초"; }
  function ago(t) { var s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? s + "초 전" : s < 3600 ? Math.floor(s / 60) + "분 전" : s < 86400 ? Math.floor(s / 3600) + "시간 전" : Math.floor(s / 86400) + "일 전"; }
  function nums(items) { var c = []; return items.map(function (it) { c.length = it.level + 1; c[it.level] = (c[it.level] || 0) + 1; return c.map(function (x) { return x || 1; }).join("."); }); }
  function kids(items, i) { return i + 1 < items.length && items[i + 1].level > items[i].level; }
  function sum(items) {
    var leaves = items.filter(function (it, i) { return !kids(items, i); }), done = leaves.filter(function (x) { return x.status === "done"; }).length;
    var starts = items.map(function (x) { return x.started; }).filter(function (x) { return x; });
    var all = leaves.length > 0 && done === leaves.length;
    return { total: leaves.length, done: done, pct: leaves.length ? Math.round(done * 100 / leaves.length) : 0, all: all,
      started: starts.length ? Math.min.apply(null, starts) : null, ended: all ? Math.max.apply(null, items.map(function (x) { return x.ended || 0; })) : null };
  }
  function opened(t) { return t.state === "doing" || t.state === "paused"; }
  // (이 글은 TypeScript 템플릿 문자열 안이라 역슬래시가 한 번 풀림: 정규식 대신 문자열 함수로. 2026-11-18 역슬래시 정규식이 '//' 주석이 되어 작업판이 비었음)
  function normCwd(c) {
    var s = String(c || "").split(String.fromCharCode(92)).join("/");
    while (s.length > 1 && s.charAt(s.length - 1) === "/") s = s.slice(0, -1);
    return s || "/";
  }
  function isLinuxAbs(s) { return s.charAt(0) === "/" && s.charAt(1) !== "/"; }
  function pkey(t) {
    var n = normCwd(t.cwd);
    return (isLinuxAbs(n) ? "lx:" : (t.remote ? "nb:" : "pc:")) + n;
  }
  function badge(t, s) {
	if (t.gate) return '<span class="bd ' + (t.gate.state === "ok" ? "done" : "warn") + '">' +
	  (t.gate.state === "wait" ? "리뷰 대기" : t.gate.state === "fix" ? "리뷰에서 고칠 것" : "리뷰 통과") + " (" + t.gate.step + "단계" + (t.gate.by ? " · " + esc(t.gate.by) : "") + ")</span>";
    if (t.state === "dropped") return '<span class="bd drop">폐기</span>';
    if (t.state === "done") return '<span class="bd done">' + (t.manual && !s.all ? "완료 처리" : "완료") + "</span>";
    if (t.state === "paused") return '<span class="bd pause">쉬는 중</span>';
    return t.stopped ? '<span class="bd warn">요청 끝남 · 남은 단계 있음</span>' : '<span class="bd doing">하는 중</span>';
  }
  function cmds(t) {
    var c = opened(t) ? (t.state === "paused" ? ["이어서", "완료", "폐기"] : ["완료", "폐기"]) : ["이어서"];
    return '<div class=cmds>' + c.map(function (x) { var s = "/todo " + x + " " + t.no; return '<button data-c="' + s + '" title="눌러서 복사한 뒤 pi 입력창에 붙여 넣기">' + s + "</button>"; }).join("") +
      (opened(t) ? "" : ' <span class="mute small">(다시 열기)</span>') + "</div>";
  }
  function steps(t) {
    var items = t.items || [], no = nums(items), live = t.state === "doing" && !t.stopped, html = "", foldAt = -1;
    items.forEach(function (it, i) {
      if (foldAt >= 0 && it.level > foldAt) return;
      foldAt = -1;
      if (it.level >= depth) return;
      var k = t.id + ":" + i, has = kids(items, i), folded = has && !!foldMap[k], cnt = "";
      if (folded) foldAt = it.level;
      if (has) { var n = 0, dn = 0; for (var j = i + 1; j < items.length && items[j].level > it.level; j++) if (!kids(items, j)) { n++; if (items[j].status === "done") dn++; } cnt = ' <span class=kids>(' + dn + "/" + n + ")</span>"; }
      var tg = has && it.level + 1 < depth ? '<button class=fold data-k="' + k + '" title="하위 단계 접기·펼치기">' + (folded ? "▸" : "▾") + "</button>" : "<span class=fold0></span>";
      // 어림(~): 시작을 알리지 않고 끝난 단계는 앞 목록을 받은 때부터. 처음 목록에서 이미 끝난 단계는 걸린 시간을 모르므로 끝 시각만
      var tm = !it.started ? "" : it.approx && it.ended && it.ended - it.started < 1000 ? "끝 " + when(it.ended)
        : (it.approx ? "~" : "") + when(it.started) + " → " + (it.ended ? hms(it.ended) + " · " + dur(it.ended - it.started)
        : live ? '<span class=live data-s="' + it.started + '"></span>' : t.stopped ? "하던 중 (요청 끝까지 " + dur(t.stopped - it.started) + ")" : "하던 중");
      html += '<div class="row ' + it.status + '" style="padding-left:' + (4 + it.level * 22) + 'px">' + tg + "<span class=ic>" + (it.status === "done" ? "●" : it.status === "doing" ? "◐" : "○") +
        "</span><span class=no>" + no[i] + "</span><span class=tx>" + esc(it.text) + cnt + "</span><span class=tm>" + tm + "</span></div>";
    });
    return html;
  }
  var WHY = { dropped: "뺌", reopened: "다시 엶", reset: "되돌림" };
  function spanUnion(rm) {
    var known = 0, intervals = [];
    for (var i = 0; i < rm.length; i++) {
      var r = rm[i];
      if (r.started !== null && r.started !== undefined) {
        known++;
        if (r.ended > r.started) intervals.push([r.started, r.ended]);
      }
    }
    if (!intervals.length) return { ms: 0, known: known };
    intervals.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var ms = 0, curStart = intervals[0][0], curEnd = intervals[0][1];
    for (var j = 1; j < intervals.length; j++) {
      var st = intervals[j][0], en = intervals[j][1];
      if (st <= curEnd) {
        if (en > curEnd) curEnd = en;
      } else {
        ms += curEnd - curStart;
        curStart = st;
        curEnd = en;
      }
    }
    ms += curEnd - curStart;
    return { ms: ms, known: known };
  }
  function removedHtml(t) {
    var rm = t.removed || [];
    if (!rm.length) return "";
    var u = spanUnion(rm);
    var rows = rm.map(function (r) {
      var has = r.started !== null && r.started !== undefined;
      var tm = has ? (r.approx ? "~" : "") + dur(r.ended - r.started) : "?";
      var p = r.path ? '<span class=rpath>' + esc(r.path) + " &gt; </span>" : "";
      return '<div class=rrow><span class=rwhy>' + (WHY[r.why] || esc(r.why)) + '</span><span class=rtx>' + p + "<del>" + esc(r.text) + '</del></span><span class=tm>' + tm + "</span></div>";
    }).join("");
    return '<details class=removed><summary>뺀 단계 ' + rm.length + "개 · 쓴 시간 " + (u.known ? dur(u.ms) : "?") + "</summary><div class=rlist>" + rows + "</div></details>";
  }
  // P2-2: 뜻있는 계획 재편·통폐합 이력은 removed 와 따로 접어 보여 준다
  function planHistoryHtml(t) {
    var ph = t.planHistory || [];
    if (!ph.length) return "";
    var rows = ph.map(function (e) {
      var dd = (e.dropped || []).map(function (r) { return '<span class=rtx><del>' + esc(r.text) + '</del></span>'; }).join("");
      return '<div class=rrow><span class=rwhy>' + (e.kind === "merge" ? "통폐합" : "재편") + '</span><span class=rtx>' + e.fromCount + '건 → ' + e.toCount + '건 ' + when(e.at) + ' ' + dd + '</span></div>';
    }).join("");
    return '<details class=removed><summary>계획 변경 이력 ' + ph.length + '건</summary><div class=rlist>' + rows + '</div></details>';
  }
  function card(t) {
    var s = sum(t.items || []), op = openMap[t.id] !== undefined ? openMap[t.id] : tab === "open";
    var rmStarts = (t.removed || []).map(function (x) { return x.started; }).filter(function (x) { return x !== null && x !== undefined; });
    var allStarts = (s.started ? [s.started] : []).concat(rmStarts);
    var cardStart = allStarts.length ? Math.min.apply(null, allStarts) : null;
    var end = t.state === "dropped" ? "폐기 " + when(t.closed) : t.state === "done" ? when(s.ended || t.closed) : t.stopped ? "요청 끝 " + when(t.stopped) : t.state === "paused" ? "쉬는 중" : "진행 중";
    var took = cardStart ? dur((t.state === "doing" && !t.stopped ? Date.now() : s.ended || t.closed || t.stopped || t.updated) - cardStart) : "—";
    return '<details class="task st-' + t.state + '" data-id="' + t.id + '"' + (op ? " open" : "") + "><summary><span class=tno>#" + t.no + "</span><span class=ttl>" + esc(t.title || t.request || "(요청 글 없음)") +
      "</span>" + (t.range ? '<span class="bd">범위 ' + t.range.from + "~" + t.range.to + "단계</span>" : "") + badge(t, s) + '<span class=prog><i style="width:' + s.pct + '%"></i></span><span class=cnt>' + s.done + "/" + s.total + "</span><span class=up data-u=" + t.updated + ">" + ago(t.updated) + "</span></summary>" +
      '<div class=body><div class=grid><div><b>시작</b>' + when(cardStart || t.created) + "</div><div><b>끝</b>" + end + "</div><div><b>걸린 시간</b>" + took + "</div><div><b>마지막 갱신</b>" + when(t.updated) +
      "</div><div><b>목록</b>" + (t.source === "plan" ? "승인한 계획" : "pi 가 만든 목록") + "</div></div>" + cmds(t) + steps(t) + removedHtml(t) + planHistoryHtml(t) + "</div></details>";
  }
  function render() {
    var tasks = (data && data.tasks) || [], open = tasks.filter(opened), closed = tasks.filter(function (t) { return !opened(t); });
    $("t-open").textContent = "진행 " + open.length; $("t-closed").textContent = "완료 " + closed.length;
    $("t-open").className = tab === "open" ? "on" : ""; $("t-closed").className = tab === "closed" ? "on" : "";
    var ps = {}, po = [];
    tasks.forEach(function (t) { var k = pkey(t); if (!ps[k]) { ps[k] = t.project; po.push(k); } });
    if (proj && !ps[proj]) proj = "";
    $("proj").innerHTML = '<option value="">모든 프로젝트</option>' + po.map(function (k) { return '<option value="' + esc(k) + '"' + (k === proj ? " selected" : "") + ">" + esc(ps[k]) + "</option>"; }).join("");
    var max = 0; tasks.forEach(function (t) { (t.items || []).forEach(function (x) { if (x.level > max) max = x.level; }); });
    var lv = ""; if (max > 0) [[1, "1단계만"], [2, "2단계까지"], [99, "모두"]].forEach(function (b) { if (b[0] <= max || b[0] === 99) lv += '<button data-d="' + b[0] + '" class="' + (depth === b[0] ? "on" : "") + '">' + b[1] + "</button> "; });
    $("lv").innerHTML = lv;
    var list = (tab === "open" ? open : closed).filter(function (t) { return !proj || pkey(t) === proj; });
    list.sort(tab === "open" ? function (a, b) { return (a.state === "doing" ? 0 : 1) - (b.state === "doing" ? 0 : 1) || b.updated - a.updated; } : function (a, b) { return (b.closed || 0) - (a.closed || 0); });
    var groups = {}, order = [];
    list.forEach(function (t) { var k = pkey(t); if (!groups[k]) { groups[k] = []; order.push(k); } groups[k].push(t); });
    var html = order.map(function (k) { var t0 = groups[k][0]; return "<section><h2>" + esc(t0.project) + ' <span class="mute small">' + esc(t0.cwd) + "</span></h2>" + groups[k].map(card).join("") + "</section>"; }).join("");
    $("list").innerHTML = html || '<div class="empty">' + (tab === "open" ? "진행 중인 작업이 없습니다. pi 가 여러 단계 작업을 시작하거나(todo 도구) /plan 으로 승인한 계획을 진행하면 여기에 남고, 다른 작업으로 바꿔도 '쉬는 중' 으로 남습니다."
      : "완료하거나 폐기한 작업이 없습니다.") + "</div>";
    document.title = "pi 작업판 · 진행 " + open.length;
    $("sub").textContent = "진행 " + open.length + " · 완료 " + closed.length + (data && data.updated ? " · 작업판 갱신 " + when(data.updated) : "");
    tick();
  }
  function tick() {
    var l = document.querySelectorAll(".live");
    for (var i = 0; i < l.length; i++) l[i].textContent = "하는 중 · " + dur(Date.now() - Number(l[i].getAttribute("data-s")));
    var u = document.querySelectorAll(".up[data-u]");
    for (var j = 0; j < u.length; j++) u[j].textContent = ago(Number(u[j].getAttribute("data-u")));
    $("foot").textContent = (fails > 2 ? "작업판 파일(" + FILE + ")을 읽지 못하고 있습니다. " : "3초마다 새로 읽음 · ") + "파일: " + FILE + " · 이어서·완료·폐기는 pi 입력창에 /todo 명령으로 (단추를 누르면 명령을 복사)";
  }
  function copy(text, el) {
    function ok() { el.textContent = "복사함: " + text; setTimeout(function () { el.textContent = text; }, 1500); }
    function old() { var ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); ok(); } catch (e) {} ta.remove(); }
    try { navigator.clipboard.writeText(text).then(ok, old); } catch (e) { old(); }
  }
  document.addEventListener("click", function (e) {
    var t = e.target.closest ? e.target : null; if (!t) return;
    var b = t.closest("button[data-tab]"); if (b) { tab = b.getAttribute("data-tab"); keep(); return render(); }
    b = t.closest("button[data-d]"); if (b) { depth = Number(b.getAttribute("data-d")); keep(); return render(); }
    b = t.closest("button[data-k]"); if (b) { e.preventDefault(); var k = b.getAttribute("data-k"); if (foldMap[k]) delete foldMap[k]; else foldMap[k] = 1; keep(); return render(); }
    b = t.closest("button[data-c]"); if (b) { e.preventDefault(); return copy(b.getAttribute("data-c"), b); }
    b = t.closest("button[data-all]"); if (b) { var on = b.getAttribute("data-all") === "1"; ((data && data.tasks) || []).forEach(function (x) { openMap[x.id] = on; }); if (on) foldMap = {}; keep(); return render(); }
  });
  document.addEventListener("toggle", function (e) { var d = e.target; if (d && d.matches && d.matches("details.task")) { openMap[d.getAttribute("data-id")] = d.open; keep(); } }, true);
  $("proj").addEventListener("change", function () { proj = this.value; keep(); render(); });
  window.__piBoard = function (nd) { fails = 0; if (JSON.stringify(nd) !== JSON.stringify(data)) { data = nd; render(); } };
  function poll() { var sc = document.createElement("script"); sc.src = FILE + "?r=" + Date.now(); sc.onload = function () { sc.remove(); }; sc.onerror = function () { fails++; sc.remove(); }; document.head.appendChild(sc); }
  render(); setInterval(poll, 3000); setInterval(tick, 1000);
})();
</script></body></html>
`;
}
/** 여는 방법: 브라우저 창 (explorer·open·xdg-open) 또는 편집기 탭 (code-server·code remote-cli). 세 번째 값이 "editor" 면 편집기 탭 (없으면 브라우저) */
type OpenKind = "browser" | "editor";
/** PATH 의 폴더에서 실행 파일 (보통 파일이고 실행 권한이 있는 것)을 찾아 전체 경로로 돌려줌.
 *  PATH 는 이 컴퓨터의 것이라 나누는 글자도 이 컴퓨터 기준 (delimiter: Linux ":", Windows ";" — Windows 에서 돌리는 시험의 C:\ 경로가 잘리지 않게) */
const execOnPath = (env: NodeJS.ProcessEnv, name: string): string | null => {
	for (const dir of String(env.PATH || "").split(delimiter)) {
		if (!dir) continue;
		const p = join(dir, name);
		try {
			if (statSync(p).isFile()) accessSync(p, constants.X_OK);
			else continue;
		} catch {
			continue;
		}
		return p;
	}
	return null;
};
/** 작업판을 여는 명령. PI_TODO_OPEN=0 이면 열지 않음 (시험).
 *  화면(윈도우 explorer·macOS open·DISPLAY/WAYLAND_DISPLAY 의 xdg-open)이 있으면 브라우저로,
 *  화면이 없고 VSCODE_IPC_HOOK_CLI (code-server·VS Code 원격 터미널의 편집기 연결 파일)가 있으면
 *  PATH 의 remote-cli (code-server → code) 로 "[찾은 경로, ["-r", 파일], "editor"] (지금 창의 편집기 탭에 열림) */
export function openCmd(file: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): [string, string[], OpenKind?] | null {
	if (env.PI_TODO_OPEN === "0") return null;
	if (platform === "win32") return ["explorer.exe", [file]];
	if (platform === "darwin") return ["open", [file]];
	if (env.DISPLAY || env.WAYLAND_DISPLAY) return ["xdg-open", [file]];
	if (env.VSCODE_IPC_HOOK_CLI) {
		const cli = execOnPath(env, "code-server") ?? execOnPath(env, "code");
		if (cli) return [cli, ["-r", file], "editor"];
	}
	return null;
}

export default function (pi: ExtensionAPI) {
	let mode: Mode = (globalThis as any).__piMode; // 확장을 다시 불러와도(/kit share 등) 모드 유지
	let before: Mode = "auto"; // /plan 으로 끌 때 돌아갈 모드
	let planAuto = !!(globalThis as any).__piPlanAuto; // /planauto 켜짐 (/new·확장을 다시 불러와도 유지, pi 를 끄면 꺼짐)
	let autoEntered = false; // 지금 계획 모드는 /planauto 가 켰음 (끌 때 되돌림)
	let autoAsking = false; // /planauto 가 묻는 창을 띄움
	let autoWaitReq: string | null = null; // 다른 요청 중에 /planauto 를 침: 그 요청이 끝나면 물음
	let autoDoneId = ""; // 끝났다고 물은 작업 (같은 작업을 두 번 묻지 않음)
	let lastText = ""; // 이번 요청의 마지막 답 (계획인지 볼 때)
	let planDoc = ""; // 계획 모드에서 쓴 계획서 (도구가 받은 경로. 답에 단계가 없으면 이 파일의 단계로)
	let asking = false;
	// 작업판의 작업 가운데 이 pi 의 지금 작업 (입력창 위에는 이 작업만). 끝난 작업은 다음 요청 때 화면에서 닫고, 작업판에는 완료로 남김
	let curId: string | null = null;
	let curSince = 0; // 지금 작업이 된 때 (그 뒤 사용자가 새 요청을 보내기 전에 다시 쓴 목록은 새 작업이 아니라 같은 작업을 바꿔 씀)
	let lastInputAt = 0; // 사용자가 마지막으로 요청을 보낸 때
	let lastReq = ""; // 사용자가 마지막으로 보낸 요청의 첫 줄 (작업 이름)
	const detourTracker = new DetourTracker(); // 곁길 알림 (lib/detour.ts)
	let askedTodoConfirm = false; // 이번 요청에서 새 작업 등록을 물었음
	let todoConfirmSkip = false; // 이번 요청에서 '등록하지 않음'·'바꾸지 않음'을 고름 (todo 는 같은 글만 돌려주고 목록 재촉을 끔)
	let todoSkipText = TODO_CONFIRM_SKIPPED; // 그때 todo 가 돌려줄 글 (고른 창에 맞춰)
	let planReq = ""; // 계획 모드에서 처음 보낸 요청 (승인한 계획 작업의 이름. /plan <요청> 으로 보낸 것도)
	let planModelPrev: any = null; // plan_model 로 바꾸기 전 모델 (승인 없이 계획 모드를 끄면 되돌림)
	// '새 대화로 진행' 을 고른 계획 (/plan --new 를 보내면 새 세션에서 진행). n 단계 수, task 작업판에 둘 목록, refine 지금 작업을 고침
	let fresh: { n: number; refine: boolean; task: TodoState; doc: string; plan: string } | null = null;
	let saveWarned = false;
	let autoOpened = false;
	let sinceTodo = 0; // 목록을 고친 뒤 쓰인 다른 도구 수 (todoNudge, 쓰기·실행 막기). 요청이 시작될 때 다시 셈
	let workSince = 0; // 목록을 고친 뒤 쓰인 쓰기·실행 도구 수 (요청 끝 되돌리기)
	let workGateSince = 0; // 목록을 고친 뒤 쓰인 쓰기·실행 도구 수 (임계 도달 때만 재촉. nudge 중복·읽기 도구 과잉 차단 방지, P0-3)
	let listTouched = false; // 사용자의 이번 요청에서 목록을 고쳤거나, 승인·이어서로 그 목록을 진행함 (이 요청이 그 목록의 일인지)
	let bounced = false; // 사용자의 이번 요청에서 표시를 맞추게 돌려보냄 (요청마다 한 번)
	let lastEnd = ""; // 이번 요청이 어떻게 끝났는지 (stop: 끝까지 쓴 답)
	let answerSeq = 0; // 모델의 답 번호 (한 답에 도구가 여럿이어도 막은 횟수는 하나로)
	let gateSeq = -1;
	let gateTries = 0; // 목록을 고치지 않아 막은 답 수
	let gateOff = false; // TODO_GATE_TRIES 번 막아도 고치지 않음: 이 요청 동안 막지 않음
	let todoInAnswer = false; // 이번 답에 todo 도 있음 (같은 답의 다른 도구는 막지 않음)
	let gateIntro = ""; // 같은 확장 인스턴스에서 같은 관문 안내를 요청마다 되풀이하지 않음
	let gateNotice = ""; // 요청 끝의 리뷰 대기 알림은 관문 상태마다 한 번
	const sameEditByPath = new Map<string, number>(); // 사용자 요청마다 같은 글 edit 를 경로별로 센다
	const todoEnforce = () => process.env.PI_SUBAGENT !== "1" && userConfig().todo_enforce !== false;
	// P0-3: todo_confirm 세분화 — boolean | "create" | "change" (기본 true). PI_TODO_CONFIRM=0|false|off|no 면 세션 단위로 꺼짐
	const confirmMode = (): true | false | "create" | "change" => {
		if (/^(0|false|off|no)$/i.test(process.env.PI_TODO_CONFIRM || "")) return false;
		const v = userConfig().todo_confirm;
		if (v === "create" || v === "change") return v;
		return v !== false;
	};
	const todoConfirm = (kind: "create" | "change") => {
		if (process.env.PI_SUBAGENT === "1") return false;
		const m = confirmMode();
		return m === true || m === kind;
	};
	// P0-3: gate 임계치·방식 설정 (todo_nudge_at·todo_gate_at·todo_gate_mode. gate_at 이 0 이면 차단 끔)
	//  이름에 Cfg 를 붙임: 위 단계 리뷰 관문의 gateAt(t, n, enabled) 과 헷갈리지 않게 (같은 이름이면 가려져 관문이 잘못 켜짐)
	const nudgeAtCfg = () => (Number.isInteger(userConfig().todo_nudge_at) && (userConfig().todo_nudge_at as number) > 0 ? Number(userConfig().todo_nudge_at) : TODO_NUDGE_AT);
	const gateAtCfg = () => (Number.isInteger(userConfig().todo_gate_at) && (userConfig().todo_gate_at as number) >= 0 ? Number(userConfig().todo_gate_at) : TODO_NUDGE_AGAIN);
	const gateModeCfg = () => (userConfig().todo_gate_mode === "nudge" ? "nudge" : "block");
	const reviewGateEnabled = () => userConfig().review_gate === true;
	/** 이 pi 가 그 관문을 건 쪽인지: 막기·[리뷰 통과] 안내·요청 끝 알림은 그 pi 에서만 (리뷰하는 다른 pi 는 같은 작업판을 봐도 막지 않음) */
	const gateMine = (t: Task | null | undefined) => !!t?.gate && (t.gate.holder ? t.gate.holder === kitKind() : reviewGateEnabled() || !!t.range);
	const listUpdated = () => {
		[sinceTodo, workSince, workGateSince, gateTries, gateOff, listTouched] = [0, 0, 0, 0, false, true];
		detourTracker.reset();
	};
	/** 파일을 바꾸거나 실행하는 도구인지 (읽기만 하는 명령은 아님) */
	const changesThings = (tool: string, input: any) => tool === "write" || tool === "edit" || (tool === "bash" && !!readOnlyProblem(String(input?.command || "")));
	// /review: running 리뷰 요청 중, done 끝남 (다음 요청이 시작될 때 지움: 계획 모드의 '진행할까요?' 가 리뷰 답을 계획으로 보지 않게).
	//  prev: 리뷰 모델로 바꾸기 전의 모델 (바꾸지 않았으면 null), wantId: 리뷰에 쓴 모델 id, answer: 리뷰 답
	// kind: review 리뷰, verify 리뷰 뒤 '다시 확인하기'. max 도구 횟수. found 리뷰 답, verified 확인 답 (MR 댓글 글·고치기에 씀)
	type Review = {
		phase: "running" | "done";
		kind: "review" | "verify";
		prev: any;
		who: string;
		wantId: string;
		tools: number;
		max: number;
		statusUrl: string;
		answer: string;
		focus: string;
		found: string;
		verified: string;
		checker: string;
		gate?: { taskId: string; no: number; step: number; text: string };
	};
	let review: Review | null = null;

	const setMode = (ctx: any, m: Mode) => {
		if (m === "plan" && mode !== "plan") [planDoc, planReq] = ["", ""]; // 새 계획: 지난 계획서는 잊음
		mode = m;
		(globalThis as any).__piMode = m;
		if (!ctx?.hasUI) return;
		const fg = (c: string, s: string) => (ctx.ui.theme?.fg ? ctx.ui.theme.fg(c, s) : s);
		ctx.ui.setStatus("mode", m === "plan" ? fg("warning", "계획 모드 · 읽기와 계획서만 (/plan 끄기)") : m === "ask" ? fg("accent", "확인 모드 (/mode 바꾸기)") : undefined);
	};
	/** 지금 작업 (다른 pi 가 쉬게 하거나 폐기·완료 처리했으면 없음. 모든 단계가 끝난 작업은 다음 요청 때까지 그대로) */
	const cur = (): Task | null => {
		const t = curId ? activeBoard().tasks.find((x) => x.id === curId) : undefined;
		return t && (t.state === "doing" || (t.state === "done" && !t.manual)) ? t : null;
	};
	// 한 글로 넘김: pi 화면은 목록의 항목을 10개까지만 보여 주고 나머지는 "... (widget truncated)" 로 자름 (줄바꿈은 그대로 보임)
	const showSteps = (ctx: any) => {
		if (!ctx?.hasUI) return;
		const t = cur();
		ctx.ui.setWidget("pi-kit-plan", t?.items.length ? [todoWidget(t)] : undefined);
	};
	const here = (t: Task | null) => !!t && sameWhere(t, todoWhere());
	const waitingGate = (): Task | null =>
		activeBoard().tasks
			.filter((t) => here(t) && t.source === "plan" && t.gate?.state === "wait")
			.sort((a, b) => b.updated - a.updated)[0] || null;
	const todoFile = () => boardPath(workDir(), "board.html");
	/** 작업판을 고치고 입력창 위 목록을 다시 그림 (쓰지 못하면 한 번 알림) */
	const edit = async (ctx: any, fn: (b: Board) => boolean | void | Promise<boolean | void>): Promise<boolean> => {
		let ok = true;
		try {
			await editBoardHere(fn);
			saveWarned = false;
		} catch (e) {
			ok = false;
			if (!saveWarned) ctx?.ui?.notify?.(`작업판 파일을 쓰지 못했습니다: ${(e as Error).message}`, "warning");
			saveWarned = true;
		}
		showSteps(ctx);
		return ok;
	};
	let lastWhereKey = "";
	let lastCtx: any = null;
	/** 작업판을 지금 실행 위치(jupyter 모드면 노트북, 아니면 PC)에 맞추고, 처음 쓰는 노트북 작업판이면 예전 PC 의 remote 작업과 프로젝트별 목록을 한 번 옮김 */
	const syncBoard = async (ctx: any = lastCtx, reload = false): Promise<boolean> => {
		if (ctx) lastCtx = ctx;
		const wd = workDir();
		const w = todoWhere(wd);
		const switched = lastWhereKey !== w.key;
		if (wd.remote && (reload || switched || !remoteBoards.has(boardPath(wd)))) {
			try {
				await loadBoardHere(wd);
				saveWarned = false;
			} catch (e) {
				if (!saveWarned) ctx?.ui?.notify?.(`작업판 파일을 읽지 못했습니다: ${(e as Error).message}`, "warning");
				saveWarned = true;
				return false;
			}
		}
		// 옮기기·맞추기는 세션 시작과 위치를 바꿀 때만 (요청마다 하면 작업판이 새로 만들어진 뒤 그 요청 안에서 예전 목록을 다시 가져옴)
		const nb = notebookMode(wd);
		const needRemote = switched && wd.remote && !(activeBoard().imported || []).includes("pc-remote-v1");
		const needLegacy = switched && !(activeBoard().imported || []).includes(w.key);
		const needNb = switched && nb && activeBoard().tasks.some((t) => !t.remote);
		if (needRemote || needLegacy || needNb) {
			const pc = needRemote ? loadBoard() : null;
			let moved: string[] = [];
			await edit(ctx, async (b) => {
				let changed = false;
				if (pc && !(b.imported || []).includes("pc-remote-v1")) {
					moved = importRemoteTasks(b, pc);
					changed = true;
				}
				if (needLegacy && (await importLegacyHere(b, w.key, Date.now(), wd))) changed = true;
				if (nb && notebookTasks(b)) changed = true;
				return changed;
			});
			if (moved.length) editBoard((b) => void (b.tasks = b.tasks.filter((t) => !moved.includes(t.id))));
		}
		if (switched || !cur() || !here(cur())) {
			const me = kitKind();
			const t = activeBoard()
				.tasks.filter((x) => x.state === "doing" && here(x) && (!x.by || x.by === me) && (!todoSummary(x).all || !!x.gate))
				.sort((a, b) => b.updated - a.updated)[0];
			// 세션 중에 다른 pi(같은 노트북의 다른 키트)가 바꾼 작업을 지금 작업으로 잡을 때는 시작 시각을 0 으로:
			//  지금 요청이 그 작업을 연 요청이 아니므로 새 요청의 규칙(keepsTask)으로 같은 작업인지 가린다
			const since = switched ? Date.now() : t && t.id === curId ? curSince : 0;
			[curId, curSince] = [t?.id ?? null, since];
		}
		lastWhereKey = w.key;
		if (switched) showSteps(ctx);
		return true;
	};
	((globalThis as any).__piOnWorkDir ||= {}).modes = () => {
		const wd = workDir();
		if (wd.remote && wd.cwd === "/" && !wd.home) return;
		void syncBoard(lastCtx, true);
	};
	/** 작업판을 연다. 여는 방법이 없으면 null, 있으면 { kind: 여는 방법, done: 열린 뒤 결과(ok) }를 줌.
	 *  브라우저 창(explorer·open·xdg-open)은 전처럼 바로 ok=true (띄운 뒤의 오류는 막지 않음).
	 *  편집기 탭(code-server remote-cli)은 비동기로 끝나기를 기다려 (10초 안팎) 종료 코드가 0 이어야만 ok=true —
	 *  소켓이 닫힌 창을 가리켜 실패하면 (tmux 안에서 pi 를 켠 경우 등) 부르는 쪽이 그 결과로 경고를 낼 수 있게 */
	const openTodo = (file: string): Promise<{ kind: OpenKind; ok: boolean }> | null => {
		const c = openCmd(file);
		if (!c) return null;
		const kind: OpenKind = c[2] === "editor" ? "editor" : "browser";
		try {
			const ch = spawn(c[0], c[1], { detached: kind === "browser", stdio: "ignore" });
			if (kind === "browser") {
				ch.on("error", () => {});
				ch.unref();
				return Promise.resolve({ kind, ok: true });
			}
			return new Promise((res) => {
				let over = false;
				const fin = (ok: boolean) => {
					if (over) return;
					over = true;
					clearTimeout(timer);
					res({ kind, ok });
				};
				const timer = setTimeout(() => {
					ch.kill();
					fin(false);
				}, 10_000);
				timer.unref(); // 결과를 기다리는 일이 pi 를 살아 있게 하지 않음
				ch.on("error", () => fin(false));
				ch.on("exit", (code) => fin(code === 0));
			});
		} catch {
			return null;
		}
	};
	/** 새 작업을 지금 작업으로. 하던 작업이 같은 키트가 진행 중이면 쉬는 중으로, 다른 키트가 진행 중이면 그대로 둔다. */
	const newTask = async (ctx: any, s: TodoState): Promise<{ paused: Task | null; note: string }> => {
		const now = Date.now();
		let paused: Task | null = null;
		let note = "";
		await edit(ctx, (b) => {
			const old = curId ? b.tasks.find((t) => t.id === curId) : undefined;
			if (old?.state === "doing" && !todoSummary(old).all) {
				if (old.by && old.by !== kitKind()) {
					note = `앞 작업 #${old.no} 은 다른 키트가 진행 중이라 그대로 둠`;
				} else {
					[old.state, old.stopped, paused] = ["paused", null, old];
					note = `앞 작업 #${old.no} 은 쉬는 중으로 작업판에 남김`;
				}
			}
			const t = addTask(b, s, now);
			t.sessionId ||= ctx?.sessionManager?.getSessionId?.() || SESSION; // P1-3: 같은 세션의 후속 수정 라운드를 되찾아 붙이는 기준
			[curId, curSince] = [t.id, now];
		});
		// 내 설정 "todo_open": true 면 새 작업이 생길 때 (세션에 한 번) 작업판을 연다 (화면이 있으면 브라우저 창, code-server 터미널에서는 편집기 탭).
		//  저절로 열 때는 알림 없음: 창·탭이 저절로 열리는 것이 이미 표시이고, 실패해도 전처럼 창이 안 열리는 뿐이므로 조용히 넘긴다 (필요하면 언제든 /todo open)
		if (!workDir().remote && ctx?.hasUI && !autoOpened && userConfig().todo_open === true) {
			const opened = openTodo(todoFile()); // 저절로 열 때는 결과가 어떻게 끝나든 알림을 내지 않는다 (Promise 결과는 버림)
			if (opened) autoOpened = true; // 여는 방법이 있었으면 한 번 연 셈 (성패와 무관하게 세션에 한 번만 시도)
		}
		return { paused, note };
	};
	/** 지금 작업의 목록을 바꿈 (작업판에서 없어졌으면 새 작업으로). 이 키트가 진행 중으로 표시 */
	const updateTask = async (ctx: any, s: TodoState, alias: string[] = []) => {
		let found = false;
		await edit(ctx, (b) => {
			const t = curId ? b.tasks.find((x) => x.id === curId) : undefined;
			if (!t) return false;
			found = true;
			t.sessionId ||= ctx?.sessionManager?.getSessionId?.() || SESSION; // P1-3
			if (t.manual && (s as Task).rounds) delete t.manual; // 수동 완료 작업에 라운드를 병합할 때는 그대로 재오픈 (resumeTask 와 같게)
			putTask(t, s, Date.now());
			if (alias.length) [t.alias, t.lastTop] = [[...new Set([...(t.alias || []), ...alias.map(textKey)])].slice(-60), alias.map(textKey)];
			t.by = kitKind();
		});
		if (!found) return newTask(ctx, s);
	};
	// /plan·/mode 는 목록을 닫지 않음: 진행하던 계획을 계획 모드에서 다듬으면 그 목록에 이어 붙임 (replanTodo). 끝난 목록은 다음 요청 때 닫힘.
	//  2026-11-04 전에는 승인한 계획의 목록을 닫아서, 다듬은 계획을 승인하면 끝난 단계까지 처음부터 다시 셈
	const openTodoOf = () => {
		const t = cur();
		return t && isOpen(t) && !todoSummary(t).all && here(t) ? t : null;
	};

	pi.on("session_start", async (_event: unknown, ctx: any) => {
		if (process.env.PI_SUBAGENT === "1") {
			setMode(ctx, "auto");
			return;
		}
		if (!(globalThis as any).__piModeStarted) {
			(globalThis as any).__piModeStarted = true;
			const want = NAMES[String(userConfig().default_mode || "").trim().toLowerCase()];
			if (want && ctx.hasUI) setMode(ctx, want); // pi -p 처럼 물을 수 없는 실행은 늘 자동
			else setMode(ctx, mode);
		} else setMode(ctx, mode);
		showPlanAuto(ctx);
		// 2026-11-02.1 의 프로젝트별 목록 파일과 예전 PC 작업판의 remote 작업은 한 번 작업판으로 옮김. 이 프로젝트에서 하던 작업은 이어서 (pi 를 다시 켜거나 /new·/reload)
		lastWhereKey = "";
		await syncBoard(ctx, true);
		// /plan --new 로 넘긴 계획 (앞 세션의 확장이 globalThis 에 둠): 새 세션을 열면 pi 가 확장을 새로 불러오므로 모드·작업판은 여기(새 확장)에서 정하고,
		//  보낼 글은 withSession 이 새 세션으로 보냄 (2026-11-05 실제 pi: 앞 확장에서 정한 자동 모드가 새 확장에 가지 않아 진행 요청이 계획 모드로 감)
		const g = globalThis as any;
		const hand = g.__piPlanFresh;
		if (hand && (_event as any)?.reason === "new" && Date.now() - hand.t < 120_000) {
			g.__piPlanFresh = null;
			setMode(ctx, "auto");
			if (hand.refine) await updateTask(ctx, hand.task);
			else await newTask(ctx, hand.task);
			const done = (cur()?.items || []).filter((it) => it.level === 0).flatMap((it, i) => (it.status === "done" ? [i + 1] : []));
			[planDoc, planReq] = ["", ""];
			await toExecuteModel(ctx);
			g.__piPlanFreshSend = userAsk(proceedText(hand.n, "auto", hand.doc, done, hand.plan, "fresh", hand.task.items), `(계획대로 진행, 새 대화, ${hand.n}단계)`);
		}
		showSteps(ctx);
	});

	// 계획 모드: 요청 앞에 안내 (/ 로 시작하는 명령·템플릿은 그대로 두어야 펼쳐짐)
	pi.on("input", async (event: any, ctx: any) => {
		const text = String(event.text || "");
		if (text.startsWith("/")) return;
		// 다른 pi 가 같은 작업판에서 리뷰 결과를 썼을 수 있으므로 지금 작업이 있을 때 사용자 요청마다 다시 읽는다.
		// /todo clear 직후에는 다른 예전 작업을 임의로 지금 작업으로 잡지 않는다.
		if (event.source !== "extension" && curId && lastWhereKey === todoWhere().key) {
			try {
				await loadBoardHere(workDir());
				showSteps(ctx);
			} catch {}
		} else if (lastWhereKey !== todoWhere().key) await syncBoard(ctx, event.source !== "extension");
		if (event.source !== "extension" && text.trim()) {
			// /remember 로 지침을 더한 요청 앞에 붙은 안내를 작업 이름에서 뺀다
			// (기억한 글에 괄호가 들어 있을 수 있어 '…)' 다음 빈 줄까지를 뗌: 회사 2026-11-18 '단계 완료시(1, 2, 3...)')
			const userText = text.replace(/^\(사용자가 \/remember 로 지침에 더한 내용입니다\. 지금부터 지켜 주세요: [\s\S]*?\)\n\n/, "");
			[lastReq, lastInputAt] = [cut(userText.trim().split("\n")[0], 100), Date.now()];
			[workSince, listTouched, bounced, gateTries, gateOff] = [0, false, false, 0, false];
			sameEditByPath.clear();
			askedTodoConfirm = false;
			todoConfirmSkip = false;
			detourTracker.reset();
		}
		const t = cur();
		if (event.source !== "extension" && text.trim() && t?.source === "plan" && t.gate && t.gate.state !== "wait" && gateMine(t)) {
			const sig = `${t.id}:${t.gate.step}:${t.gate.state}:${t.gate.at}`;
			if (sig !== gateIntro) {
				gateIntro = sig;
				let note = t.gate.state === "ok" && t.range
					? `[리뷰 통과] 새 범위 ${t.range.from}~${t.range.to}단계만 진행하세요.`
					: t.gate.state === "ok"
					? `[리뷰 통과] ${t.gate.step}단계: 이 단계의 변경을 커밋한 뒤 ${topIndexes(t)[t.gate.step] === undefined ? "작업을 마치세요" : `${t.gate.step + 1}단계로 진행하세요`}.`
					: `[리뷰: 고칠 것] ${t.gate.step}단계, 리뷰 글: ${t.gate.note || "(경로 없음)"}`;
				if (t.gate.state === "fix" && t.gate.note) {
					try {
						const b = await readTarget(target(t.gate.note));
						if (b) note += `\n\n리뷰 글 앞부분:\n${b.toString("utf8").slice(0, 4000)}`;
					} catch {}
				}
				if (t.gate.state === "ok" && !t.range && topIndexes(t)[t.gate.step] === undefined) {
					await edit(ctx, (b) => {
						const x = b.tasks.find((y) => y.id === t.id);
						if (!x) return false;
						delete x.gate;
						finishIfDone(x, Date.now());
					});
				}
				return transformInput(text, `${note}\n\n${text}`);
			}
		}
		if (event.source !== "extension" && t && !isOpen(t)) {
			curId = null; // 끝난 작업은 화면에서 닫음 (작업판에는 완료로 남음)
			showSteps(ctx);
		}
		// /planauto: 진행 중인 작업이 없는데 새 요청을 침 -> 대기 계획이 있으면 묻고, 없으면 계획부터. 답을 기다리는 중에 줄 세운 글은 그대로 보냄
		if (planAuto && event.source !== "extension" && text.trim() && mode !== "plan" && ctx.hasUI && !review && !(globalThis as any).__piReview && ctx.isIdle?.() !== false && !openTodoOf()) {
			const waiting = waitingPlans(activeBoard().tasks, here);
			if (waiting.length) {
				const p = await planAutoPick(ctx, planAutoMenu("request", null, waiting, text));
				if (!p) {
					ctx.ui.setEditorText?.(text); // Esc: 보내지 않고 입력창에 돌려줌
					return { action: "handled" as const };
				}
				if (p.act === "switch") {
					await planAutoDo(ctx, p, text);
					return { action: "handled" as const };
				}
				if (p.act === "plain") return;
			}
			await enterPlan(ctx);
			ctx.ui.notify("계획 자동: 이 요청은 계획부터 세웁니다 (/planauto 끄기)", "info");
		}
		if (mode !== "plan" || !text.trim() || review?.phase === "running") return; // 리뷰 요청에는 계획 안내를 붙이지 않음 (리뷰는 따로 읽기만)
		if (!planReq) planReq = cut(text.trim().split("\n")[0], 100);
		return transformInput(text, `${planNote(planDir())}${planNow(openTodoOf())}\n\n${text}`);
	});

	pi.on("tool_call", async (event: any, ctx: any) => {
		// 리뷰하는 동안: 읽기만, REVIEW_TOOLS_MAX 번까지 (고급 모델은 도구마다 질문 하나를 더 씀)
		if (review?.phase === "running") {
			const t = String(event.toolName || "");
			const ok = t === "bash" ? !readOnlyProblem(String(event.input?.command || "")) && !event.guardReason : READ_TOOLS.has(t) && t !== "ask_user";
			if (!ok) return { block: true, reason: "리뷰 중이라 파일을 바꾸거나 명령을 실행하지 않습니다. 고칠 것은 답에 적어 주세요 (리뷰가 끝나면 사용자가 고칠지 정합니다)." };
			if (++review.tools > review.max) return { block: true, reason: `${review.kind === "verify" ? "확인" : "리뷰"}에서 도구는 ${review.max}번까지입니다. 지금까지 본 것으로 답해 주세요.` };
			return;
		}
		const tool = String(event.toolName || "");
		const input = event.input || {};
		const waiting = cur();
		if (waiting?.source === "plan" && waiting.gate?.state === "wait" && gateMine(waiting) && changesThings(tool, input)) {
			return { block: true, reason: `${waiting.range ? `지정한 범위(${waiting.range.from}~${waiting.range.to}단계까지)가 끝남. ` : ""}${waiting.gate.step}단계 리뷰를 기다리는 중: 다음 단계로 가지 말고, ${waiting.gate.step}단계에서 한 것을 짧게 정리하고 멈추세요.` };
		}
		if (tool === "edit") {
			const edits: any[] = Array.isArray(input.edits) ? [...input.edits] : [];
			if (input.oldText !== undefined || input.newText !== undefined) edits.push({ oldText: input.oldText, newText: input.newText });
			if (edits.length && edits.every((e) => typeof e?.oldText === "string" && typeof e?.newText === "string" && e.oldText === e.newText)) {
				const path = String(input.path || input.file_path || "(경로 없음)");
				const n = (sameEditByPath.get(path) || 0) + 1;
				sameEditByPath.set(path, n);
				const again = n >= 2 ? " 같은 요청에서 또 같게 보냈습니다. 그 부분을 read 로 다시 읽고, 고친 파일 전체를 write 로 다시 쓰세요." : "";
				return {
					block: true,
					reason: `${path}: 바꿀 글과 새 글이 똑같아 바뀌는 것이 없습니다. 고치려던 글자(예: 빠진 기호)를 newText 에 넣었는지 확인하세요.${again}`,
				};
			}
		}
		// 목록을 오래 고치지 않으면 쓰기·실행을 막음 (읽기는 그대로). 알림은 무시할 수 있어 (2026-11-06)
		if (mode !== "plan" && !todoInAnswer && !gateOff && !todoConfirmSkip && changesThings(tool, input) && gateModeCfg() === "block" && gateAtCfg() > 0 && workGateSince >= gateAtCfg()) {
			const t = cur();
			if (t?.items.length && isOpen(t) && !todoSummary(t).all && todoEnforce()) {
				if (gateSeq !== answerSeq) {
					gateSeq = answerSeq;
					gateTries++;
				}
				if (gateTries <= TODO_GATE_TRIES) return { block: true, reason: todoGateText(t, workGateSince) };
				gateOff = true;
				ctx.ui?.notify?.(`pi 가 할 일 목록을 고치지 않아 ${TODO_GATE_TRIES}번 막은 뒤 이 요청 동안은 막지 않습니다 (끄기: /hooks off todo)`, "warning");
			}
		}
		if (mode === "auto") return;
		const guardWhy: string | undefined = event.guardReason;
		const problem = tool === "bash" ? readOnlyProblem(String(input.command || "")) : null;
		if (mode === "plan") {
			if ((READ_TOOLS.has(tool) || tool === "todo") && !guardWhy) return; // 할 일 목록은 작업 폴더를 바꾸지 않음
			if (tool === "bash" && !problem && !guardWhy) return;
			const dir = planDir();
			if ((tool === "write" || tool === "edit") && !guardWhy && isPlanDoc(projectRel(input.path, workDir()), dir)) {
				planDoc = String(input.path);
				return;
			}
			const why =
				tool === "bash"
					? `읽기 전용 명령만 실행합니다 (막은 부분: ${problem || guardWhy})`
					: tool === "write" || tool === "edit"
						? `파일을 바꾸지 않았습니다 (계획서는 ${dir}/ 아래의 .md 나 이름에 '계획'·plan 이 든 .md 로만 쓸 수 있음)`
						: `${tool} 도구는 쓰지 않습니다`;
			return { block: true, reason: `계획 모드라서 ${why}. 바꾸거나 실행해야 하는 일은 계획의 단계로 적어 주세요. 사용자가 계획을 승인하면 그때 진행합니다.` };
		}
		// 확인 모드
		if (tool !== "write" && tool !== "edit" && tool !== "bash") return;
		if (tool === "bash" && !problem && !guardWhy) return; // 읽기만 하는 명령은 묻지 않음
		const { title, body } = await preview(tool, input);
		if (!ctx.hasUI) {
			return { block: true, reason: `확인 모드인데 물어볼 수 없는 실행 방식이라 실행하지 않았습니다 (${title}). 사용자에게 직접 하도록 부탁하세요.` };
		}
		const ok = await ctx.ui.confirm(title, `${body.slice(0, 2500)}\n\n${guardWhy ? `주의: ${guardWhy}\n` : ""}진행할까요? (확인 모드 · /mode 로 바꾸기)`);
		if (ok) return;
		return {
			block: true,
			terminate: true,
			reason: "사용자가 이 작업을 거절했습니다. 같은 작업을 다시 요청하지 말고, 다른 방법을 쓰거나 사용자에게 어떻게 할지 물어보세요.",
		};
	});

	// 모델이 만든 목록을 작업 중에 고치지 않으면 결과에 안내 (질문을 더 쓰지 않음: 이미 가는 결과에 붙고, todo 는 다음 블록과 함께 돎)
	pi.on("tool_result", async (event: any) => {
		// 승인한 계획의 목록에도 (2026-11-04 실제 Copilot: "[N단계 완료]" 는 마지막 답에 한꺼번에 적어 진행 중에는 0/8 그대로)
		const t = cur();
		if (event.toolName === "todo" || todoConfirmSkip || review?.phase === "running" || !t?.items.length || !isOpen(t) || todoSummary(t).all || mode === "plan") return;
		if (!changesThings(String(event.toolName || ""), event.input)) return; // 읽기 도구는 카운트·nudge 모두 생략 (P0-3)
		workSince++;
		workGateSince++;
		const nA = nudgeAtCfg(), gA = gateAtCfg();
		if (workGateSince !== nA && (gA <= 0 || workGateSince !== gA)) return;
		const plan = t.source === "plan" ? t.items.filter((it) => it.level === 0).length : 0;
		// 임계치에 도달한 바로 그 1회에만 붙임 (이후 읽기 도구에 중복 부착 없음). "nudge" 모드에서는 "막힙니다" 거짓 경고를 넘김
		const willBlockNext = workGateSince === gA && gA > 0 && gateModeCfg() === "block" && todoEnforce();
		return { content: [...(Array.isArray(event.content) ? event.content : []), { type: "text", text: todoNudge(todoSummary(t).current, plan, willBlockNext) }] };
	});

	// 요약(compaction) 뒤: 지금 작업이 끝나지 않았으면 다음 사용자 요청이나 (넘쳐서 요약한 뒤 다시 하는 요청이면) 다음 도구 결과에 한 번 붙임
	let afterCompact = false;
	const compactWanted = () => {
		const t = cur();
		return afterCompact && !!t?.items.length && isOpen(t) && !todoSummary(t).all ? t : null;
	};
	pi.on("session_compact", async (_event: unknown, ctx: any) => {
		afterCompact = true;
		const t = compactWanted();
		if (t) ctx.ui?.notify?.(`앞 대화를 요약했습니다. 다음 요청에 지금 작업 #${t.no} 의 단계를 다시 알립니다`, "info");
	});
	pi.on("input", async (event: any) => {
		const text = String(event.text || "");
		if (!afterCompact || text.startsWith("/") || !text.trim()) return;
		const t = compactWanted();
		afterCompact = false;
		if (t) return transformInput(text, `${compactNote(t)}\n\n${text}`);
	});
	pi.on("tool_result", async (event: any) => {
		if (!afterCompact || review?.phase === "running") return;
		const t = compactWanted();
		afterCompact = false;
		if (t) return { content: [...(Array.isArray(event.content) ? event.content : []), { type: "text", text: compactNote(t) }] };
	});

	// 작은 모델 방어: 곁길 알림 (도구 오류 뒤 todo 없이 도구를 계속 쓸 때 6·12·20번째 결과 끝에 안내)
	pi.on("tool_result", async (event: any) => {
		try {
			if (!detourReminderEnabled(userConfig())) return;
			const reminder = detourTracker.onToolResult(event, cur(), lastReq);
			if (!reminder) return;
			const content = Array.isArray(event.content) ? [...event.content, { type: "text", text: reminder }] : [{ type: "text", text: reminder }];
			return { content };
		} catch {}
	});

	// 요청이 끝났는데 지금 작업이 다 끝나지 않았으면 그 시각을 적음 (브라우저가 '진행 중' 으로 시간을 계속 세지 않게). 다음 요청이 시작되면 지움
	pi.on("agent_end", async (event: any, ctx: any) => {
		const lastMsg = (event?.messages || []).at(-1);
		lastEnd = lastMsg?.role === "assistant" ? String(lastMsg.stopReason || "") : "unfinished";
		const t = cur();
		if (!t?.items.length || !isOpen(t) || todoSummary(t).all || review) return;
		await edit(ctx, (b) => {
			const x = b.tasks.find((y) => y.id === t.id);
			if (!x) return false;
			x.stopped = Date.now();
		});
	});
	// 요청이 끝났는데 일을 한 뒤로 목록을 고치지 않았으면 표시만 맞추게 한 번 돌려보냄. 완료 점검·목표 확인과 함께 보내지 않게 hooks.ts 가 그 뒤에 부름 (확장을 다시 불러오면 새 것으로 바뀜).
	//  이 요청이 그 목록의 일일 때만 (목록을 고쳤거나, 승인·이어서로 진행). 다른 일을 시킨 요청, Esc·오류·거부로 멈춘 요청, 계획 모드, 리뷰, 화면이 없는 실행은 하지 않음
	(globalThis as any).__piTodoBounce = (ctx: any) => {
		const waiting = cur();
		if (waiting?.source === "plan" && waiting.gate?.state === "wait" && gateMine(waiting) && ctx?.hasUI) {
			const sig = `${waiting.id}:${waiting.gate.step}:${waiting.gate.at}`;
			if (gateNotice !== sig) {
				gateNotice = sig;
				ctx.ui.notify(`${waiting.gate.step}단계 끝: PC 에서 /review 로 리뷰해 주세요 (통과해야 다음 단계로). 건너뛰려면 /review 건너뛰기`, "info");
			}
			return true;
		}
		if (bounced || lastEnd !== "stop" || workSince < 1 || !ctx?.hasUI || mode === "plan" || review || (globalThis as any).__piReview) return;
		const t = cur();
		if (todoConfirmSkip || !t?.items.length || !isOpen(t) || todoSummary(t).all || !(listTouched || curSince >= lastInputAt) || !todoEnforce()) return;
		if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
		bounced = true;
		ctx.ui.notify("일을 한 뒤로 할 일 목록이 고쳐지지 않아 표시만 맞추게 합니다 (요청마다 한 번. 끄기: /hooks off todo)", "info");
		pi.sendUserMessage(userAsk(todoBounceText(t), "(할 일 목록 표시 맞추기)"));
		return true;
	};

	/** 작업을 지금 작업으로 되돌려 이어서 보냄 (하던 작업은 쉬는 중으로). /todo 이어서, /planauto */
	const resumeTask = async (ctx: any, t: Task, extra = "", range?: Task["range"]) => {
		const now = Date.now();
		await edit(ctx, (b) => {
			const x = b.tasks.find((y) => y.id === t.id);
			if (!x) return false;
			// 다른 키트가 만든·진행하던 작업도 이어서 할 수 있음 (계획은 원래 키트, 개발은 API 키트). 이어서 한 키트가 by 가 됨
			if (range) {
				passReviewGate(x, now, "새 범위");
				x.range = range;
				for (const it of x.items) if (it.status === "doing") it.status = "todo";
				reopenStep(x, range.from, now);
			}
			const old = curId && curId !== x.id ? b.tasks.find((y) => y.id === curId) : undefined;
			if (old?.state === "doing" && !todoSummary(old).all) [old.state, old.stopped] = ["paused", null];
			[x.state, x.closed, x.stopped, x.updated] = ["doing", null, null, now];
			x.by = kitKind();
			delete x.manual;
			[curId, curSince] = [x.id, now];
		});
		const back = cur();
		if (!back) return;
		listUpdated();
		bounced = false;
		if (!ctx.isIdle()) ctx.ui.notify(`지금 요청이 끝나면 작업 #${back.no} 을(를) 이어서 보냅니다`, "info");
		setTimeout(() => pi.sendUserMessage(userAsk(resumeText(back, extra), `(작업 #${back.no} 이어서)`), { deliverAs: "followUp" }), 0);
	};
	/** 작업판의 작업을 닫거나 쉬게 함. /todo 완료·폐기, /planauto */
	const setTaskState = async (ctx: any, t: Task, state: "paused" | "done" | "dropped") => {
		await edit(ctx, (b) => {
			const x = b.tasks.find((y) => y.id === t.id);
			if (!x) return false;
			if (state === "paused") [x.state, x.stopped] = ["paused", null];
			else [x.state, x.closed, x.stopped, x.manual] = [state, Date.now(), null, true];
			if (x.id === curId) curId = null;
		});
	};

	// ── /planauto: 갈림길마다 묻고 고른 대로 ──
	const showPlanAuto = (ctx: any) => {
		if (!ctx?.hasUI) return;
		const fg = (c: string, s: string) => (ctx.ui.theme?.fg ? ctx.ui.theme.fg(c, s) : s);
		ctx.ui.setStatus("plan-auto", planAuto ? fg("accent", "계획 자동 (/planauto 끄기)") : undefined);
	};
	const planAutoOff = async (ctx: any) => {
		[planAuto, autoWaitReq] = [false, null];
		(globalThis as any).__piPlanAuto = false;
		showPlanAuto(ctx);
		if (mode === "plan" && autoEntered) {
			setMode(ctx, before === "plan" ? "auto" : before);
			await restorePlanModel(ctx);
		}
		autoEntered = false;
		ctx.ui.notify(`계획 자동을 껐습니다 (지금: ${LABEL[mode]} 모드)`, "info");
	};
	const enterPlan = async (ctx: any) => {
		if (mode === "plan") return;
		before = mode;
		autoEntered = true;
		setMode(ctx, "plan");
		await toPlanModel(ctx);
	};
	/** 묻는 창을 띄우고 고른 것을 돌려줌 (Esc 면 없음) */
	const planAutoPick = async (ctx: any, menu: { title: string; picks: PlanAutoPick[] }): Promise<PlanAutoPick | undefined> => {
		autoAsking = true;
		try {
			const label = await ctx.ui.select(menu.title, menu.picks.map((p) => p.label));
			return menu.picks.find((p) => p.label === label);
		} finally {
			autoAsking = false;
		}
	};
	const planAutoDo = async (ctx: any, p: PlanAutoPick, req = "") => {
		const t = p.task as Task;
		if (p.act === "off") return planAutoOff(ctx);
		if (p.act === "continue" || p.act === "switch") {
			if (mode === "plan") {
				setMode(ctx, before === "plan" ? "auto" : before);
				autoEntered = false;
				[planDoc, planReq] = ["", ""];
				await toExecuteModel(ctx);
			}
			return await resumeTask(ctx, t, req);
		}
		if (p.act === "pause") {
			await setTaskState(ctx, t, "paused");
			return ctx.ui.notify(`작업 #${t.no} 을(를) 쉬는 중으로 두었습니다 (다시: /todo 이어서 ${t.no}). 다음 요청을 보내면 계획 자동이 묻습니다`, "info");
		}
		if (p.act === "done") {
			await setTaskState(ctx, t, "done");
			return planAutoAsk(ctx, "finished", t);
		}
		if (p.act === "refine") {
			await enterPlan(ctx);
			return ctx.ui.notify("계획 모드: 고칠 점을 적어 보내세요. 지금 목록을 함께 보내 고친 계획 전체를 다시 받습니다 (/planauto 끄기)", "info");
		}
		if (p.act !== "new") return;
		// 새 계획: 진행하던 계획을 쉬게 함 (그대로 두면 계획 모드의 요청에 그 목록이 붙어 '다듬기' 가 됨)
		const now = openTodoOf();
		if (now) await setTaskState(ctx, now, "paused");
		await enterPlan(ctx);
		[planDoc, planReq] = ["", ""];
		if (!req) return ctx.ui.notify("계획 모드: 파일을 바꾸지 않고 계획부터 세웁니다. 요청을 적어 보내세요 (/planauto 끄기)", "info");
		setTimeout(() => pi.sendUserMessage(userAsk(req), { deliverAs: "followUp" }), 0);
	};
	const planAutoAsk = async (ctx: any, kind: PlanAutoKind, active: Task | null, req = "") => {
		const waiting = waitingPlans(activeBoard().tasks, here).filter((t) => t.id !== active?.id);
		const p = await planAutoPick(ctx, planAutoMenu(kind, active, waiting, req));
		if (p) return planAutoDo(ctx, p, req);
		ctx.ui.notify("그대로 둡니다. 다음 요청을 적어 보내세요 (/planauto 끄기)", "info");
		if (req) ctx.ui.setEditorText?.(req);
	};
	/** 켤 때: 진행 중인 계획·대기 중인 계획을 보고 묻는다. 요청을 주었고 둘 다 없으면 묻지 않고 그 요청으로 계획부터 */
	const planAutoStart = async (ctx: any, req: string) => {
		const t = openTodoOf();
		const active = t?.source === "plan" ? t : null;
		if (req && !active && !waitingPlans(activeBoard().tasks, here).length) return planAutoDo(ctx, { label: "", act: "new" }, req);
		return planAutoAsk(ctx, "start", active, req);
	};
	// 요청이 끝나 쉴 때. 완료 점검·목표 확인·목록 맞추기가 끝나고 아무것도 보내지 않았을 때 hooks.ts 가 부름 (함께 보내면 뒤의 것이 '이미 처리 중' 이 됨).
	//  Esc·오류·사용량 제한으로 끝난 요청, 계획 모드(거기서는 승인 창이 물음), 리뷰, 화면이 없는 실행에서는 묻지 않음
	(globalThis as any).__piPlanAutoSettled = (ctx: any) => {
		if (!planAuto || autoAsking || asking || !ctx?.hasUI || review || (globalThis as any).__piReview) return;
		if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
		const notify = (e: unknown) => {
			try {
				ctx.ui.notify(`계획 자동이 묻지 못했습니다: ${(e as Error).message}`, "warning");
			} catch {}
		};
		if (autoWaitReq !== null) {
			const req = autoWaitReq;
			autoWaitReq = null;
			return void planAutoStart(ctx, req).catch(notify);
		}
		if (mode === "plan" || lastEnd !== "stop") return;
		const t = cur();
		if (!t?.items.length || !here(t) || !(listTouched || curSince >= lastInputAt || workSince >= 1)) return;
		if (todoSummary(t).all) {
			if (autoDoneId === t.id || (t.source !== "plan" && !waitingPlans(activeBoard().tasks, here).length)) return;
			autoDoneId = t.id;
			return void planAutoAsk(ctx, "finished", t).catch(notify);
		}
		if (t.source === "plan" && isOpen(t)) return void planAutoAsk(ctx, "stopped", t).catch(notify);
	};

	pi.on("agent_start", async (_event: unknown, ctx: any) => {
		await syncBoard(ctx, true);
		const t = cur();
		if (t?.stopped)
			await edit(ctx, (b) => {
				const x = b.tasks.find((y) => y.id === t.id);
				if (!x) return false;
				x.stopped = null;
			});
		[sinceTodo, workGateSince] = [0, 0];
		detourTracker.reset();
		lastText = "";
		fresh = null; // '새 대화로 진행' 을 고른 뒤 /plan --new 대신 다른 요청을 보냄: 없던 일로
		if (review?.phase === "done") review = null;
		if (!review) (globalThis as any).__piReview = undefined;
	});

	// 리뷰 요청이 끝나면 바로 원래 모델로 (그사이 사용자가 넣어 둔 다음 요청이 리뷰 모델로 돌지 않게). Esc·오류로 끝나도.
	//  오류 뒤 pi 의 자동 다시 시도는 키트 설정에서 꺼 둠 (settings.json retry.enabled false. 확장은 다시 시도할지 알 수 없음).
	//  __piReview 는 다음 요청이 시작될 때 지움: 확장마다 불러오는 순서가 달라도(리눅스는 폴더 순서) 이 요청의 끝 처리에서 리뷰였음을 봄
	pi.on("agent_end", async (event: any, ctx: any) => {
		if (review?.phase !== "running") return;
		const r = review;
		r.phase = "done";
		(globalThis as any).__piReview = "done";
		const msgs: any[] = event?.messages || [];
		const last = [...msgs].reverse().find((m) => m?.role === "assistant");
		r.answer = last && last.stopReason !== "aborted" && last.stopReason !== "error" ? textOf(last) : "";
		// 오류 글: 중계 서버의 오류는 '429: {"message":"…"}' 모양이라 message 만
		const err = String(last?.errorMessage || "오류");
		const why = last?.stopReason === "error" ? `: ${(err.match(/"message"\s*:\s*"((?:[^"\\]|\\.)+)"/)?.[1] || err.split("\n")[0]).slice(0, 160)}` : last?.stopReason === "aborted" ? " (멈춤)" : "";
		if (r.prev) {
			try {
				const ok = await (pi as any).setModel(r.prev);
				if (ok === false) ctx.ui?.notify?.(`원래 모델(${r.prev.id})로 돌아가지 못했습니다. /model 로 골라 주세요`, "warning");
			} catch (e) {
				ctx.ui?.notify?.(`원래 모델(${r.prev.id})로 돌아가지 못했습니다: ${(e as Error).message}`, "warning");
			}
		}
		// Copilot·사내AI: 중계 서버가 리뷰 모델을 실제로 골랐는지 (메뉴에 없거나 꺼져 있으면 지금 모델로 답함)
		if (r.statusUrl) {
			try {
				const st: any = await (await fetch(r.statusUrl, { signal: AbortSignal.timeout(3000) })).json();
				if (st?.model_id === r.wantId && st.model_ok === false) {
					r.who = `${r.who} 대신 그때의 모델`; // '고칠까요?'·'문제 없음' 에 리뷰한 모델을 바로 적음
					ctx.ui?.notify?.(
						`리뷰 모델 '${st.model || r.wantId}' 을(를) Copilot 메뉴에서 고르지 못해 그때의 모델로 리뷰했습니다 (메뉴에 없거나 사용량 한도로 보임, 추측). 리뷰 결과를 그 점을 감안해 보세요`,
						"warning",
					);
				}
			} catch {}
		}
		// 사용량 제한이어도 리뷰는 자동으로 다시 하지 않음 (copilot-session.ts 가 __piReview 를 보고 건너뜀)
		if (!r.answer) ctx.ui?.notify?.(`${r.kind === "verify" ? "확인" : "리뷰"}가 끝까지 되지 않았습니다${why}${r.prev ? ` (원래 모델 ${r.prev.id} 로 돌아옴)` : ""}. 다시 하려면 /review`, "warning");
	});

	pi.on("message_end", async (event: any, ctx: any) => {
		const m = event.message;
		if (m?.role !== "assistant") return;
		answerSeq++;
		todoInAnswer = Array.isArray(m.content) && m.content.some((c: any) => c?.type === "toolCall" && c.name === "todo");
		const text = textOf(m);
		lastText = m.stopReason === "aborted" || m.stopReason === "error" ? "" : text;
		const t = cur();
		const marks = [...text.matchAll(/(\d{1,2})\s*단계\s*(?:완료|끝)/g)].map((x) => Number(x[1]));
		if (!t?.items.length || !isOpen(t) || !marks.length) return;
		let changed = false;
		await edit(ctx, (b) => {
			const x = b.tasks.find((y) => y.id === t.id);
			if (!x) return false;
			const now = Date.now();
			for (const n of marks) {
				if (x.gate?.state === "wait" || (x.range && (n < x.range.from || n > x.range.to))) continue;
				const saved = x.range ? x.items.map(it => ({ ...it })) : null;
				const done = stepDone(x, n, now);
				if (saved) preserveOutsideRange(x, saved);
				if (done) changed = true;
				if (gateAt(x, n, reviewGateEnabled()) && (done || (x.gate?.state === "fix" && x.gate.step === n))) {
					waitReviewGate(x, x.range?.to ?? n, now);
					changed = true;
					break;
				}
			}
			if (!changed) return false;
			finishIfDone(x, now);
			x.by = kitKind();
		});
		if (changed) listUpdated();
	});

	/** 승인한 계획을 진행할 모델로 바꾼다 (고급 모델로 계획했으면 기본 모델로). 같은 대화에서 모델만 바뀌므로 계획은 그대로 이어 봄.
	 *  같은 제공자 안에서만 바꾼다 (사내AI 로 계획했는데 기본 모델이 Copilot 이면 그대로: 대화가 다른 중계 서버로 넘어감). provider/id 로 적었으면 그대로 */
	async function toExecuteModel(ctx: any) {
		planModelPrev = null; // 계획을 승인했으므로 이후에는 계획 전 모델로 되돌리지 않음
		const want = executeModel();
		const cur = ctx.model;
		if (!want || !cur || (cur.provider === want.provider && cur.id === want.id) || typeof (pi as any).setModel !== "function") return;
		if (!want.explicit && cur.provider !== want.provider) return;
		const m = ctx.modelRegistry?.find?.(want.provider, want.id);
		if (!m) return ctx.ui.notify(`계획을 진행할 모델 ${want.provider}/${want.id} 을(를) 모델 목록에서 찾지 못해 지금 모델(${cur.id})로 진행합니다`, "warning");
		try {
			// setModel 은 인증이 없으면 오류 대신 false 를 돌려줌 (릴리스 전 검토: 그때도 '진행은 … 로' 라고 알렸음)
			const ok = await (pi as any).setModel(m);
			if (ok === false) return ctx.ui.notify(`진행할 모델(${want.id})로 바꾸지 못해 지금 모델(${cur.id})로 진행합니다 (그 모델의 로그인·인증을 확인하세요)`, "warning");
			ctx.ui.notify(`계획은 ${cur.id} 로 세웠고, 진행은 ${want.id} 로 합니다 (바꾸지 않으려면 내 설정 파일에 "plan_execute_model": "same")`, "info");
		} catch (e) {
			ctx.ui.notify(`진행할 모델(${want.id})로 바꾸지 못해 지금 모델(${cur.id})로 진행합니다: ${(e as Error).message}`, "warning");
		}
	}

	/** 사용자가 계획 모드로 들어갈 때 설정한 계획 모델로 바꾼다. 실패해도 계획 모드는 그대로 이어 간다. */
	async function toPlanModel(ctx: any) {
		const cur = ctx.model;
		const wants = planModels(cur);
		if (!wants.length || !cur) return;
		const order = wants.slice(0, 4).map((x) => x.id).join(" → ") + (wants.length > 4 ? " → …" : "");
		const found = wants.map((want) => ({ want, model: ctx.modelRegistry?.find?.(want.provider, want.id) })).find((x) => x.model);
		if (!found) return ctx.ui.notify(`계획 모델 목록(${order})을 모델 목록에서 찾지 못해 지금 모델(${cur.id})로 계획합니다`, "warning");
		const { want, model: m } = found;
		if (cur.provider === want.provider && cur.id === want.id) return;
		if (!want.explicit && cur.provider !== want.provider) return;
		if (typeof (pi as any).setModel !== "function") return ctx.ui.notify(`계획 모델(${want.id})로 바꾸지 못해 지금 모델(${cur.id})로 계획합니다`, "warning");
		try {
			const ok = await (pi as any).setModel(m);
			if (ok === false) return ctx.ui.notify(`계획 모델(${want.id})로 바꾸지 못해 지금 모델(${cur.id})로 계획합니다 (그 모델의 로그인·인증을 확인하세요)`, "warning");
			planModelPrev = cur;
			const run = executeModel()?.id || cur.id;
			ctx.ui.notify(`계획은 ${want.id} 로 세우고 진행은 ${run} 로 합니다 (순서: ${order}; 끄려면 내 설정에서 plan_model 을 지우세요)`, "info");
		} catch (e) {
			ctx.ui.notify(`계획 모델(${want.id})로 바꾸지 못해 지금 모델(${cur.id})로 계획합니다: ${(e as Error).message}`, "warning");
		}
	}

	/** 승인하지 않고 계획 모드를 나갈 때, plan_model 로 바꾸기 전 모델로 돌아간다. */
	async function restorePlanModel(ctx: any) {
		const prev = planModelPrev;
		planModelPrev = null;
		if (!prev || typeof (pi as any).setModel !== "function") return;
		try {
			const ok = await (pi as any).setModel(prev);
			if (ok === false) ctx.ui.notify(`계획 전 모델(${prev.id})로 돌아가지 못했습니다. /model 로 골라 주세요`, "warning");
		} catch (e) {
			ctx.ui.notify(`계획 전 모델(${prev.id})로 돌아가지 못했습니다: ${(e as Error).message}`, "warning");
		}
	}

	// 계획이 오면 진행할지 묻는다 (기다리지 않고 따로: 다른 확장의 '끝남' 알림이 늦어지지 않게.
	//  계획서 읽기도 따로: jupyter 모드에서는 노트북을 거쳐 오래 걸릴 수 있고, 그동안 pi 는 새 입력을 미룸)
	pi.on("agent_settled", async (_event: unknown, ctx: any) => {
		if (mode !== "plan" || asking || !ctx.hasUI || review) return; // 리뷰 답(번호 목록)은 계획이 아님
		const picked = planSteps(lastText);
		const fromAnswer = replanSteps(lastText, openTodoOf(), picked) || picked;
		const doc0 = planDoc;
		if (fromAnswer.length < 2 && !doc0) return;
		asking = true;
		setTimeout(async () => {
			try {
				let found = fromAnswer;
				let doc = fromAnswer.length >= 2 ? doc0 : "";
				let src = lastText; // 단계를 읽은 글 (하위 작업도 여기서)
				const old = openTodoOf();
				// 계획을 계획서로만 남기고 답에는 '계획서를 썼다' 만 적은 경우, 또는 진행하던 계획을 계획서에서 다듬고 답에는 바뀐 점만 번호로 적은 경우
				//  (계획서 쪽이 진행하던 목록과 겹치는 단계가 더 많으면 계획서로). 30초 넘게 걸리면 보지 않음
				if (doc0 && (found.length < 2 || old)) {
					try {
						let timer: any;
						const b = await Promise.race([readTarget(target(doc0)), new Promise<null>((ok) => (timer = setTimeout(() => ok(null), 30000)))]).finally(() => clearTimeout(timer));
						const docText = b ? b.toString("utf8") : "";
						const fromDoc0 = planSteps(docText);
						const fromDoc = replanSteps(docText, old, fromDoc0) || fromDoc0;
						if (fromDoc.length >= 2 && (found.length < 2 || replanScore(fromDoc, old) > replanScore(found, old))) [found, doc, src] = [fromDoc, doc0, docText];
					} catch {}
				}
				if (found.length < 2) return;
				// 진행하던 목록이 있으면 (계획을 다듬음) 이어 붙인 모양을 미리 보고, 단계 수가 바뀌는 것을 묻는 창에 적음
				const w = todoWhere();
				const meta = { project: w.project, cwd: w.cwd, remote: w.remote, request: planReq || lastReq, title: userConfig().todo_title_sanitize !== false ? cut(cleanRequestTitle(planReq || lastReq), 30) : undefined }; // P1-2: 계획 경로는 planReq 기준 + cleanRequestTitle (설계 271)
				const oldN = old ? old.items.filter((it) => it.level === 0).length : 0;
				let kids = planKids(src, found);
				const nKids = kids.reduce((a, k) => a + k.length, 0);
				const preview = replanTodo(old, found, Date.now(), meta, kids);
				const nDone = preview.items.filter((it) => it.level === 0 && it.status === "done").length;
				// 진행하던 작업과 겹치는 단계가 하나도 없으면 새 작업 (하던 작업은 작업판에 쉬는 중으로 남음)
				const also = !old ? "" : preview.updates === 1 ? ` · 새 작업 (지금 작업 #${old.no} 은 쉬는 중으로)` : ` · 지금 목록 ${oldN}단계를 이 계획으로 바꿈`;
				// 진행하던 작업이 있으면 pi 가 본 것(고침·새 작업)과 반대로 하는 고르기도 (단계 글만으로는 다듬은 계획과 '고치기·시험' 같은 단계가 겹친 새 계획을 가릴 수 없음)
				const flip = !old ? "" : preview.updates === 1 ? `진행 (자동) · 지금 작업 #${old.no} 을 이 계획으로 고침` : `진행 (자동) · 새 작업으로 (지금 작업 #${old.no} 은 쉬는 중으로)`;
				const pick = await ctx.ui.select(
					`이 계획대로 진행할까요? (${found.length}단계${nDone ? `, 그중 ${nDone}단계는 끝남` : ""}${nKids ? ` · 하위 작업 ${nKids}개` : ""}${also})`,
					[...CHOICES.map((c) => c[0]), PLAN_EDIT, PLAN_FRESH, ...(flip ? [flip] : [])],
				);
				const flipped = !!flip && pick === flip;
				// 계획 고쳐서 진행 (2026-11-05, Claude Code 의 Ctrl+G 를 보고): 편집기에서 고친 계획을 다시 읽어 그대로 진행
				let how: "" | "edit" | "fresh" = "";
				if (pick === PLAN_EDIT) {
					const edited = await ctx.ui.editor("계획 고치기: 단계는 1. 2. 처럼 번호, 하위 작업은 그 아래에 들여 쓴 - 목록 (저장하면 이 계획대로 진행)", planOutline(found, kids));
					const st = planSteps(edited || "");
					if (st.length < 2) {
						if (mode === "plan") ctx.ui.notify(edited?.trim() ? "고친 계획에서 번호를 붙인 단계를 2개 이상 찾지 못해 계획 모드를 유지합니다" : "계획을 고치지 않아 계획 모드를 유지합니다", "warning");
						return;
					}
					[found, kids, how] = [st, planKids(edited || "", st), "edit"];
				} else if (pick === PLAN_FRESH) how = "fresh";
				const next = flipped || how ? "auto" : CHOICES.find((c) => c[0] === pick)?.[1];
				if (!next || mode !== "plan") {
					if (mode === "plan") ctx.ui.notify("계획 모드를 유지합니다. 고칠 점을 적어 보내세요 (/plan 으로 끄기)", "info");
					return;
				}
				const now0 = openTodoOf();
				const made = replanTodo(now0, found, Date.now(), meta, kids);
				const refine = !!now0 && (made.updates > 1) !== flipped;
				const task = !refine ? replanTodo(null, found, Date.now(), meta, kids) : made.updates === 1 ? replanTodo(now0, found, Date.now(), meta, kids, { sameTask: true }) : made;
				const plan = how ? planOutline(found, kids) : "";
				if (how === "fresh") {
					// 새 대화로 진행 (2026-11-05, Claude Code 의 '승인할 때 대화 비우기' 를 보고): pi 는 새 세션을 명령에서만 열 수 있어,
					//  입력창에 /plan --new 를 넣어 두고 Enter 로. 그때까지 계획 모드 그대로 (그사이 다른 요청을 보내면 없던 일로)
					fresh = { n: found.length, refine, task, doc, plan };
					ctx.ui.setEditorText("/plan --new");
					return ctx.ui.notify("새 대화로 진행: 입력창의 /plan --new 를 Enter 로 보내면 새 세션(새 대화)에서 이 계획만 넘겨 진행합니다 (그만두려면 지우고 다른 요청)", "info");
				}
				setMode(ctx, next);
				if (refine) await updateTask(ctx, task);
				else await newTask(ctx, task);
				const done = (cur()?.items || []).filter((it) => it.level === 0).flatMap((it, i) => (it.status === "done" ? [i + 1] : []));
				[planDoc, planReq] = ["", ""];
				await toExecuteModel(ctx);
				listUpdated();
				bounced = false;
				pi.sendUserMessage(userAsk(proceedText(found.length, next, doc, done, plan, how, task.items), `(계획대로 진행, ${found.length}단계${how === "edit" ? ", 고친 계획" : ""})`));
			} catch (e) {
				// 여기서 던지면 처리되지 않은 오류로 pi 가 꺼질 수 있음
				try {
					ctx.ui.notify(`계획 진행을 묻지 못했습니다: ${(e as Error).message}`, "warning");
				} catch {}
			} finally {
				asking = false;
			}
		}, 0);
	});
	// 리뷰가 끝나 쉬면: 찾은 것이 있으면 고칠지 묻는다 (다른 확장의 '끝남' 처리가 늦어지지 않게 따로. 계획 모드의 위 처리는 review 가 있으면 건너뜀)
	pi.on("agent_settled", async (_event: unknown, ctx: any) => {
		const r = review;
		if (r?.phase !== "done" || !r.answer || !ctx.hasUI) return;
		const answer = r.answer;
		r.answer = ""; // 한 번만
		if (r.kind === "verify") {
			r.verified = answer;
			if (verifyClean(answer) && !r.gate) return ctx.ui.notify(`확인(${r.checker}): 리뷰에서 찾은 것 가운데 고칠 것이 없습니다 (확인 답을 보세요)`, "info");
		} else {
			r.found = answer;
			if (reviewClean(answer) && !r.gate) return ctx.ui.notify(`리뷰(${r.who}): 문제 없음${r.prev ? ` · 원래 모델 ${r.prev.id} 로 돌아왔습니다` : ""}`, "info");
		}
		setTimeout(() => reviewAsk(ctx, r).catch(() => {}), 0);
	});
	/** 리뷰·확인 뒤 고르기: 고치기, 다시 확인하기 (리뷰 뒤 한 번), MR 댓글 글로 저장 (저장하면 다시 물음), 그대로 두기 */
	async function reviewAsk(ctx: any, r: Review, saved = false) {
		const now = ctx.model?.id || "지금 모델";
		const FIX = `고치기 (${now} 로${r.verified ? ", 확인에서 맞음인 것만" : ""})`;
		const VERIFY = `다시 확인하기 (찾은 것이 맞는지 ${now} 로 코드만 확인, 고치지 않음)`;
		const MR = "MR 댓글 글로 저장 (파일로만, 올리지 않음)";
		const KEEP = "그대로 두기 (나중에 직접)";
		const PASS = "통과 (개발 쪽이 다음 단계로)";
		const FINDINGS = "고칠 것 있음 (리뷰 글을 개발 쪽에 넘김)";
		const title = r.verified ? `확인(${r.checker}) 결과대로 고칠까요?` : `리뷰(${r.who})에서 찾은 것을 고칠까요?`;
		const pick = await ctx.ui.select(title, [...(r.gate ? [PASS, FINDINGS] : []), FIX, ...(r.verified ? [] : [VERIFY]), ...(saved ? [] : [MR]), KEEP]);
		if (pick === PASS && r.gate) {
			await edit(ctx, (b) => {
				const t = b.tasks.find((x) => x.id === r.gate!.taskId);
				return t ? void passReviewGate(t, Date.now(), r.who) : false;
			});
			return ctx.ui.notify(`작업 #${r.gate.no}의 ${r.gate.step}단계 리뷰를 통과시켰습니다. 개발 쪽의 다음 요청에서 이어집니다`, "info");
		}
		if (pick === FINDINGS && r.gate) {
			const path = `docs/reviews/작업${r.gate.no}-${r.gate.step}단계.md`;
			try {
				const body = [
					`# 작업 ${r.gate.no} · ${r.gate.step}단계 리뷰`,
					"",
					`단계: ${r.gate.text}`,
					`리뷰: ${r.who}`,
					"",
					(r.verified || r.found).trim(),
					"",
				].join("\n");
				await writeTarget(target(path), Buffer.from(body, "utf8"));
				await edit(ctx, (b) => {
					const t = b.tasks.find((x) => x.id === r.gate!.taskId);
					if (!t?.gate || t.gate.step !== r.gate!.step) return false;
					t.gate = { step: r.gate!.step, state: "fix", at: Date.now(), by: r.who, note: path, ...(t.gate.holder ? { holder: t.gate.holder } : {}) };
					t.state = "doing";
					t.closed = null;
					reopenStep(t, r.gate!.step, Date.now());
				});
				return ctx.ui.notify(`리뷰 글을 ${path}에 저장하고 개발 쪽에 고칠 것으로 넘겼습니다`, "info");
			} catch (e) {
				return ctx.ui.notify(`리뷰 글을 넘기지 못했습니다: ${(e as Error).message}`, "warning");
			}
		}
		if (pick === FIX) return void pi.sendUserMessage(userAsk(r.verified ? REVIEW_FIX_VERIFIED : REVIEW_FIX, "(리뷰대로 고치기)"));
		if (pick === VERIFY) {
			review = { ...r, phase: "running", kind: "verify", prev: null, checker: now, wantId: "", tools: 0, max: VERIFY_TOOLS_MAX, statusUrl: "", answer: "" };
			(globalThis as any).__piReview = "running";
			ctx.ui.notify(`리뷰에서 찾은 것을 ${now} 로 다시 확인합니다 (읽기만, 고치지 않음)`, "info");
			return void pi.sendUserMessage(userAsk(REVIEW_VERIFY, "(리뷰 확인)"));
		}
		if (pick === MR) {
			try {
				const w = todoWhere();
				const d = new Date();
				const p = (x: number) => String(x).padStart(2, "0");
				const dir = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "review");
				mkdirSync(dir, { recursive: true });
				const stem = join(dir, `${String(w.project || "review").replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 40)}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`);
				let file = `${stem}.md`;
				for (let i = 2; existsSync(file); i++) file = `${stem}-${i}.md`; // 같은 초에 또 저장해도 앞 글을 덮지 않게
				writeFileSync(file, mrComment(r.found, { who: r.verified ? `${r.who} · 확인 ${r.checker}` : r.who, when: d, focus: r.focus, verified: r.verified }));
				ctx.ui.notify(`MR 댓글 글을 저장했습니다: ${file.replace(/\\/g, "/")}\n열어서 고친 뒤 GitLab MR 에 붙여 넣으세요 (pi 는 올리지 않습니다)`, "info");
			} catch (e) {
				ctx.ui.notify(`MR 댓글 글을 저장하지 못했습니다: ${(e as Error).message}`, "warning");
			}
			return reviewAsk(ctx, r, true);
		}
	}

	pi.registerCommand("plan", {
		description: "계획 모드 켜기·끄기 (켜면 파일을 바꾸지 않고 계획부터, 승인하면 진행). /plan <요청> 은 계획 모드로 바로 요청",
		handler: async (args, ctx) => {
			const req = String(args || "").trim();
			// /plan --new: 승인 창에서 '새 대화로 진행' 을 고른 계획을 새 세션에서 (계획 글만 넘김. 작업 기록은 새 세션에도 알려 줌)
			if (req === "--new") {
				const f = fresh;
				fresh = null;
				if (!f) return ctx.ui.notify("새 대화로 넘길 계획이 없습니다 (계획을 승인하는 창에서 '새 대화로 진행' 을 고르면 생김)", "warning");
				if (!ctx.isIdle()) {
					fresh = f;
					return ctx.ui.notify("지금 작업이 끝난 뒤 다시 /plan --new 를 보내 주세요", "warning");
				}
				// 계획 모드인 채로 새 세션을 엶: 작업 기록(memory.ts)이 '요약을 남길까요' 를 묻지 않음.
				//  새 세션에서는 이 확장(pi·상태)이 낡으므로 계획은 globalThis 로 넘겨 새 확장의 session_start 가 받고, 여기서는 보내기만 (새 세션의 ctx 로)
				const g = globalThis as any;
				g.__piPlanFresh = { ...f, t: Date.now() };
				g.__piPlanFreshSend = null;
				g.__piSwitchQuiet = true;
				const r = await ctx.newSession({
					withSession: async (c: any) => {
						const send = g.__piPlanFreshSend;
						g.__piPlanFreshSend = null;
						if (send) await c.sendUserMessage(send);
					},
				});
				g.__piPlanFresh = null; // 새 확장이 받지 않았으면 (그만둠 등) 지움
				g.__piSwitchQuiet = false;
				if (r?.cancelled) {
					fresh = f;
					ctx.ui.notify("새 세션을 열지 않았습니다 (계획 모드 그대로). 다시: /plan --new", "warning");
				}
				return;
			}
			if (mode === "plan" && !req) {
				setMode(ctx, before === "plan" ? "auto" : before);
				autoEntered = false;
				await restorePlanModel(ctx);
				return ctx.ui.notify(`계획 모드를 껐습니다 (지금: ${LABEL[mode]} 모드${planAuto ? ". 계획 자동이 켜져 있어 다음 새 요청은 다시 계획부터 세웁니다. /planauto 로 끔" : ""})`, "info");
			}
			if (mode !== "plan") {
				before = mode;
				setMode(ctx, "plan");
				await toPlanModel(ctx);
				if (!req) ctx.ui.notify("계획 모드: 파일을 바꾸지 않고 계획부터 세웁니다. 요청을 적어 보내세요 (/plan 으로 끄기)", "info");
			}
			if (!req) return;
			// / 로 시작하는 명령·템플릿은 대신 보내면 펼쳐지지 않고 계획 안내도 붙지 않음: 사용자가 직접 입력하게
			if (req.startsWith("/")) return ctx.ui.notify(`계획 모드입니다. / 로 시작하는 명령은 대신 보낼 수 없으니 지금 직접 입력해 주세요: ${req}`, "info");
			// 다른 작업 중이면 그 작업이 끝난 뒤 보내지도록 줄 세움 (그냥 보내면 "이미 처리 중" 오류로 요청이 사라짐. 쉬고 있으면 바로 보냄)
			if (!ctx.isIdle()) ctx.ui.notify("지금 작업이 끝나면 이 요청을 계획 모드로 이어서 보냅니다", "info");
			setTimeout(() => pi.sendUserMessage(userAsk(req), { deliverAs: "followUp" }), 0);
		},
	});

	pi.registerCommand("planauto", {
		description: "계획 자동: 진행 중·대기 중인 계획이 있으면 그 계획으로, 없으면 계획부터 세우고 진행 (갈림길마다 물음). 다시 치면 끔. /planauto <요청> 은 그 요청으로",
		handler: async (args, ctx) => {
			const req = String(args || "").trim();
			if (!ctx.hasUI) return ctx.ui.notify("/planauto 는 물어볼 수 있는 화면에서만 씁니다", "warning");
			if (planAuto && !req) return planAutoOff(ctx);
			if (!planAuto) ctx.ui.notify("계획 자동을 켰습니다: 진행 중·대기 중인 계획이 있으면 그 계획으로, 없으면 계획부터 세우고, 갈림길마다 묻습니다 (/planauto 로 끔)", "info");
			planAuto = true;
			(globalThis as any).__piPlanAuto = true;
			showPlanAuto(ctx);
			// / 로 시작하는 명령·템플릿은 대신 보내면 펼쳐지지 않음 (/plan 과 같음)
			if (req.startsWith("/")) return ctx.ui.notify(`/ 로 시작하는 명령은 대신 보낼 수 없으니 직접 입력해 주세요: ${req}`, "info");
			if (!ctx.isIdle()) {
				autoWaitReq = req;
				return ctx.ui.notify("지금 요청이 끝나면 어떻게 할지 묻습니다", "info");
			}
			await syncBoard(ctx);
			await planAutoStart(ctx, req);
		},
	});

	pi.registerTool({
		name: "todo",
		label: "할 일 목록",
		description:
			"지금 작업의 할 일 목록을 만들거나 고친다 (사용자가 입력창 위와 브라우저에서 진행을 본다). text 에 목록 전체를 한 줄에 하나씩: " +
			"'- [ ] 할 일', '- [~] 하는 중', '- [x] 끝남', 하위 단계는 두 칸 들여 쓴다. 고칠 때도 목록 전체를 다시 보낸다 (시작·끝 시각은 pi 가 적음). " +
			"지금 작업의 목록만 고친다: 쉬는 중인 다른 작업(#N)은 사용자가 /todo 이어서 N [범위] [덧붙일 말] · /todo 완료 N · /todo 폐기 N 으로 바꾸니, 그 일을 부탁받으면 이 명령을 알려 준다",
		promptSnippet: "여러 단계 작업의 할 일 목록(단계·하위 단계와 진행 상태)을 만들고 고치기",
		promptGuidelines: [TODO_GUIDE],
		// 우선순위 patch > items > text. text 는 하위 호환 (기존 호출 100% 그대로 동작)
		parameters: Type.Object({
			taskTitle: Type.Optional(Type.String({ description: "작업판 표시용 30자 이내 작업 제목(request 원본은 별도 보존)" })),
			items: Type.Optional(Type.Array(Type.Object({
				id: Type.String({ minLength: 1, maxLength: 32, description: "안정 식별자(예: s1, s2, s2.1). 이후 갱신 시 유지" }),
				title: Type.String({ minLength: 1, description: "20자 안팎 동사형 불변 제목(라벨·진행 메모 금지)" }),
				status: Type.Union([Type.Literal("todo"), Type.Literal("doing"), Type.Literal("done")]),
				parent: Type.Optional(Type.String({ description: "상위 항목 id(생략 시 level 0)" })),
				note: Type.Optional(Type.String({ description: "진행 메모·시험 결과 1줄(제목 대신 여기에 기록)" })),
				files: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
				acceptance: Type.Optional(Type.String({ description: "완료 기준 1줄" })),
			}, { additionalProperties: false }), { maxItems: 60 })),
			patch: Type.Optional(Type.Array(Type.Object({
				id: Type.String({ minLength: 1 }),
				status: Type.Optional(Type.Union([Type.Literal("todo"), Type.Literal("doing"), Type.Literal("done")])),
				note: Type.Optional(Type.String()),
				title: Type.Optional(Type.String()),
			}, { additionalProperties: false }), { maxItems: 20 })),
			text: Type.Optional(Type.String({ description: "하위 호환용 Markdown 목록('- [ ] ...')" })),
			replan: Type.Optional(Type.Boolean({ description: "true 면 단계 재편·통폐합으로 기록(removed 대신 planHistory)" })),
			continueTaskNo: Type.Optional(Type.Integer({ minimum: 1 })),
		}),
		async execute(_id: string, params: any, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: any) {
			const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
			// 계획 모드에서는 목록을 바꾸지 않음 (2026-11-04: 진행하던 8단계 계획을 다듬는 동안 모델이 '끝난 두 단계 + 계획 보완' 3줄을 보내면
			//  목록이 그것으로 바뀜). 승인한 계획이 목록이 됨
			if (mode === "plan") return reply(TODO_PLAN_MODE);
			// 이번 요청에서 '등록하지 않음'을 고르면 작업판을 고치지 않고 같은 글만 돌려준다
			if (todoConfirmSkip) return reply(todoSkipText);
			// P1-1 구조화 입력 (우선순위 patch > items > text, text 는 하위 호환). 글은 보낸 그대로 저장하고, P1-2 규칙 정제는 화면(todoWidget)과 작업 제목에만
			const sanOn = userConfig().todo_title_sanitize !== false;
			let read: TodoRead = { lines: [], skipped: [], over: 0, marks: 0 };
			let lines: TodoLine[];
			if (Array.isArray(params?.patch) && params.patch.length) {
				const t = cur();
				if (!t) return reply("바꿀 목록이 없습니다. 먼저 items 나 text 로 목록을 만들어 주세요.");
				const hit = params.patch.filter((p: any) => t.items.some((x) => x.id && x.id === String(p?.id)));
				if (!hit.length) return reply(`patch 의 id 가 지금 작업 #${t.no} 의 항목에 하나도 없습니다 (id: ${params.patch.map((p: any) => String(p?.id ?? "?")).join(", ")})`);
				lines = normalizeStructuredTodo((() => { const lastAt = []; return t.items.map((x) => { const p = hit.find((q: any) => String(q?.id) === x.id); const o: any = { id: x.id, title: p?.title ?? x.text, status: p?.status || x.status, note: p?.note || x.note, files: x.files, acceptance: x.acceptance }; if (x.level > 0) o.parent = lastAt[x.level - 1]; lastAt[x.level] = String(x.id); return o; }); })()).lines || [];
				read = { lines, skipped: [], over: 0, marks: 0 };
			} else if (Array.isArray(params?.items) && params.items.length) {
				const r = normalizeStructuredTodo(params.items);
				if (r.errors?.length) return reply(`할 일 목록을 읽지 못했습니다: ${r.errors.join(" / ")}`);
				lines = (r.lines || []).map((l) => ({ ...l, ...(read.marks ? {} : {}) }));
				read = { lines, skipped: [], over: 0, marks: 0 };
				// items 의 note·files·acceptance 는 normalizeStructuredTodo 가 이미 옮겨 담음
			} else {
				read = readTodo(params?.text);
				lines = read.lines;
			}
			if (!lines.length) return reply(TODO_HELP);
			await syncBoard(ctx);
			const w = todoWhere();
			const t0 = cur();
			let prev = here(t0) ? t0 : null;
			// P1-3 후속 수정 라운드: 끝난 작업은 다음 요청에서 닫히지만(curId=null), 같은 폴더의 같은 세션(또는 continueTaskNo 로 지정한) 목록이 오면 되찾아 같은 작업에 이어 붙인다
			let roundMerged = false;
			if (!prev) {
				const rm = userConfig().todo_round_merge || "explicit";
				// rm==="off" 이면 continueTaskNo 가 있어도 병합하지 않는다 (설계 297)
				if (rm !== "off" && (params?.continueTaskNo || rm === "session")) {
					const mergeMs = (Number(userConfig().todo_round_merge_minutes) || 30) * 60_000;
					const now0 = Date.now();
					const cands = activeBoard().tasks.filter((t) => sameWhere(t, w) && t.state === "done" && (params?.continueTaskNo
						? t.no === params.continueTaskNo
						: rm === "session" && !!t.sessionId && t.sessionId === (ctx?.sessionManager?.getSessionId?.() || SESSION) && t.closed != null && now0 - t.closed <= mergeMs));
					const p0 = cands.sort((a, b) => (b.closed ?? 0) - (a.closed ?? 0))[0] || null;
					if (p0) {
						roundMerged = true;
						[prev, curId, curSince] = [p0, p0.id, now0];
					}
				}
			}
			if (prev?.gate?.state === "wait" && gateMine(prev)) return reply("리뷰 대기 중입니다. 목록을 바꾸지 말고 멈추세요.");
			const open = !!prev && isOpen(prev) && !todoSummary(prev).all;
			// 사용자가 새 요청을 보내기 전 (계획을 승인하거나 /todo 이어서 한 그 요청 안)
			const sameReq = !!prev && curSince >= lastInputAt;
			const same = open && sameReq;
			// 새 요청 뒤에는 지금 작업의 남은 단계를 반 넘게 담은 목록만 같은 작업 (끝난 단계 하나가 겹친다고 같은 작업으로 보지 않음)
			const keeps = open && (same || keepsTask(prev as Task, lines));
			// 진행 중인 승인한 계획: 같은 단계 수일 때만 진행을 받고 글은 계획대로 (다르면 그대로 두고 고치는 법을 알림).
			//  그 계획을 진행하는 요청 안이거나, 새 요청 뒤라도 계획의 글·앞서 받은 모델의 글(alias)로 남은 단계를 이어 갈 때.
			//  그렇지 않은 새 요청 뒤의 목록(급한 일로 바꿈 등)은 새 작업
			const plan = prev?.range || (keeps && prev?.source === "plan" && (same || overlapsTask(prev, lines))) ? prev : null;
			let alias: string[] = [];
			if (plan) {
				const fit = fitPlan(plan, lines);
				if (!fit) return reply(todoPlanKeep(plan.items.filter((it) => it.level === 0).length));
				alias = lines.filter((l) => l.level === 0).map((l) => l.text);
				lines = fit;
			}
			const meta = { project: w.project, cwd: w.cwd, remote: w.remote, request: lastReq, title: params?.taskTitle ? String(params.taskTitle).slice(0, 30) : sanOn ? cut(cleanRequestTitle(lastReq), 30) : undefined };
			const newlyRemoved: RemovedStep[] = [];
			// 라운드 병합: 1차 완료 항목은 그대로 앞에 두고 새 라운드 항목을 뒤에 붙인다 (id 충돌 시 r<rounds>- 접두사). 1차 항목이 dropped 로 빠지지 않는다.
			let mergeLines = lines;
			if (roundMerged && prev) {
				const rounds = (prev.rounds || 1) + 1;
				const oldIds = new Set(prev.items.flatMap((x) => (x.id ? [x.id] : [])));
				const kept = prev.items.map((it) => ({ level: it.level, text: it.text, status: it.status, ...(it.id ? { id: it.id } : {}), ...(it.note ? { note: it.note } : {}), ...(it.files?.length ? { files: it.files } : {}), ...(it.acceptance ? { acceptance: it.acceptance } : {}) }) as TodoLine);
				const bumped = lines.map((l) => ({ ...l, ...(l.id && oldIds.has(l.id) ? { id: `r${rounds}-${l.id}` } : {}) }));
				mergeLines = [...kept, ...bumped];
			}
			const next = mergeTodo(prev, mergeLines, Date.now(), { ...meta, source: prev?.source === "plan" ? "plan" : "todo" }, { sameTask: (!!prev && (!!prev.range || sameReq)) || roundMerged, replan: params?.replan === true, range: prev?.range, outRemoved: newlyRemoved });
			if (roundMerged && prev) (next as Task).rounds = (prev.rounds || 1) + 1;
			const topKeys = (s: TodoState) => s.items.filter((it) => it.level === 0).map((it) => textKey(it.text));
			// P1-1: 최상위 항목은 id 우선 비교 — 같은 id 의 글·메모 다듬기는 단계 변경으로 세지 않는다 (오탐 확인창 방지)
			const topIds = (s: TodoState) => s.items.filter((it) => it.level === 0).map((it) => it.id);
			const topDiff = (() => {
				const aAll = prev ? prev.items.filter((it) => it.level === 0) : [];
				const bAll = next.items.filter((it) => it.level === 0);
				if (aAll.length === bAll.length && aAll.length && aAll.every((it, i) => it.id && bAll[i].id && it.id === bAll[i].id!)) return null; // 같은 id 면 글이 바뀌어도 단계 변경 아님
				const a = prev ? topKeys(prev) : [];
				const b = topKeys(next);
				if (a.length === b.length && a.every((x, i) => x === b[i])) return null;
				const added = b.filter((x) => !a.includes(x));
				const removed = a.filter((x) => !b.includes(x));
				const renamed: string[] = [];
				for (let i = 0; i < Math.min(a.length, b.length); i++) {
					if (a[i] !== b[i] && !added.includes(b[i]) && !removed.includes(a[i])) renamed.push(`${a[i]} → ${b[i]}`);
				}
				return { added, removed, renamed };
			})();
			if (prev?.range) {
				const tops = topIndexes(prev);
				for (let n = 0; n < tops.length; n++) if (n + 1 < prev.range.from || n + 1 > prev.range.to) {
					for (let i = tops[n]; i < (tops[n + 1] ?? prev.items.length); i++) next.items[i] = { ...prev.items[i] };
				}
			}
			const beforeTop = prev?.items.filter((it) => it.level === 0).map((it) => it.status) || [];
			const afterTop = next.items.filter((it) => it.level === 0).map((it) => it.status);
			const gateStep = prev?.source === "plan" && (prev.range || reviewGateEnabled())
				? afterTop.findIndex((status, i) => status === "done" && gateAt({ ...prev!, items: next.items }, i + 1, reviewGateEnabled()) && (beforeTop[i] !== "done" || (prev.gate?.state === "fix" && prev.gate.step === i + 1))) + 1
				: 0;
			// 겹치는 단계가 없거나 남은 단계를 이어 가지 않는 목록: 사용자가 새 요청을 보낸 뒤면 새 작업
			//  같은 요청 안이면 같은 작업을 바꿔 씀 (막 끝낸 목록에 단계를 더하면 그 작업을 다시 엶. 끝난 작업은 다음 요청 때 지금 작업에서 빠짐)
			let taskResult: { paused: Task | null; note: string } = { paused: null, note: "" };
			let mixed = false;
			let sameTask = !!prev && (!!prev.range || sameReq || roundMerged || (next.updates > 1 && keeps));
			// 새 작업 등록을 확인하는 창 (todo_confirm 설정이 켜져 있고 화면이 있을 때)
			const willCreate = !sameTask && !plan;
			if (willCreate && todoConfirm("create") && ctx.hasUI && !askedTodoConfirm) {
				askedTodoConfirm = true;
				const topLines = lines.filter((l) => l.level === 0);
				const topItems = topLines.slice(0, 6).map((l) => `- ${l.text}`).join("\n");
				const ellipsis = topLines.length > 6 ? "\n- …" : "";
				const title = prev
					? `지금 작업 #${prev.no} 이(가) 있는데 새 작업으로 등록할까요?\n${topItems}${ellipsis}`
					: `새 작업으로 등록할까요?\n${topItems}${ellipsis}`;
				const OPT_NEW = "a) 등록 (이 요청에서 다시 묻지 않음)";
				const OPT_OVERWRITE = "b) 지금 작업에 덮어쓰기";
				const OPT_SKIP = "c) 등록하지 않음 (이 요청에서 작업판에 등록하지 않음)";
				// 덮어쓰기는 승인한 계획이면 맨 위 단계 수가 같을 때만 (단계 수가 다르면 계획 진행·리뷰 관문의 단계가 어긋남)
				const tops = (xs: { level: number }[]) => xs.filter((x) => x.level === 0).length;
				const canOverwrite = !!prev && (prev.source !== "plan" || tops(prev.items) === tops(lines));
				const opts = [OPT_NEW, ...(canOverwrite ? [OPT_OVERWRITE] : []), OPT_SKIP];
				const pick = await ctx.ui.select(title, opts);
				if (pick === OPT_OVERWRITE && canOverwrite) {
					// 덮어쓰기: 현재 작업을 이 목록으로 고친다
					const overRemoved: RemovedStep[] = [];
					const overNext = mergeTodo(prev, lines, Date.now(), { ...meta, source: prev?.source === "plan" ? "plan" : "todo" }, { sameTask: true, range: prev?.range, outRemoved: overRemoved });
					await updateTask(ctx, overNext, alias);
					listUpdated();
					const s = todoSummary(cur());
					const notes = todoNotes(read, prev, overNext, overRemoved);
					const rmNote = removedNotice(overRemoved);
					return reply(
						`할 일 목록을 고쳤습니다 (끝남 ${s.done}/${s.total}${s.current ? `, 하는 중: ${s.current}` : ""})` +
							(notes.length ? `\n확인할 것: ${notes.join(" / ")}` : "") +
							(rmNote ? `\n${rmNote}` : ""),
					);
				}
				if (pick === OPT_SKIP || !pick) {
					todoConfirmSkip = true;
					todoSkipText = TODO_CONFIRM_SKIPPED;
					// 작업판에 등록하지 않음. 지금 작업(curId)은 그대로 두고 (하던 작업을 놓지 않게) 이 요청 동안 목록 재촉
					//  (도구 결과 안내·쓰기 막기·요청 끝 되돌림)만 끈다: todoConfirmSkip 을 각 재촉에서 봄. 다음 사용자 요청에서 풀림
					return reply(TODO_CONFIRM_SKIPPED);
				}
				// a) 등록 선택 시 아래 newTask 로직이 이어진다
			}
			// 맨 위(level 0) 단계 글이 바뀌면 사용자에게 확인 (진행 표시·하위 단계만 바뀌면 묻지 않음)
			const willChangeSteps = sameTask && topDiff && !plan && !roundMerged;
			if (willChangeSteps && todoConfirm("change") && ctx.hasUI && !askedTodoConfirm) {
				askedTodoConfirm = true;
				const titleLines = [
					prev?.by && prev.by !== kitKind() ? "(다른 키트가 진행하던 작업)" : "",
					`지금 작업 #${prev.no} 의 단계를 바꿀까요?`,
					...(topDiff.added.length ? [`+ ${topDiff.added.slice(0, 3).join(", ")}${topDiff.added.length > 3 ? " …" : ""}`] : []),
					...(topDiff.removed.length ? [`- ${topDiff.removed.slice(0, 3).join(", ")}${topDiff.removed.length > 3 ? " …" : ""}`] : []),
					...(topDiff.renamed.length ? [`~ ${topDiff.renamed.slice(0, 3).join(", ")}${topDiff.renamed.length > 3 ? " …" : ""}`] : []),
				].filter(Boolean);
				const title = titleLines.join("\n");
				const OPT_CHANGE = "a) 단계를 바꿈";
				const OPT_NEW = "b) 새 작업으로 등록";
				const OPT_CANCEL = "c) 바꾸지 않음";
				const pick = await ctx.ui.select(title, [OPT_CHANGE, OPT_NEW, OPT_CANCEL]);
				if (pick === OPT_CANCEL || !pick) {
					todoConfirmSkip = true;
					todoSkipText = TODO_STEP_CONFIRM_CANCELLED;
					return reply(TODO_STEP_CONFIRM_CANCELLED);
				}
				if (pick === OPT_NEW) {
					sameTask = false;
				}
			}
			if (sameTask) await updateTask(ctx, next, alias);
			else {
				// 앞 작업의 단계를 섞어 보냄: 글이 같은 단계가 있을 때만 (같은 요청이면 겹침이 없어도 next 가 같은 작업으로 이어져 updates > 1 이 됨)
				mixed = !!prev && lines.some((l) => prev.items.some((o) => o.level === l.level && textKey(o.text) === textKey(l.text)));
				taskResult = await newTask(ctx, mergeTodo(null, promoteFirstTodo(lines), Date.now(), { ...meta, source: "todo" })); // P0-3: 전부 [ ] 로 온 신규 작업은 첫 leaf 만 doing 으로 승격
			}
			if (sameTask && gateStep > 0) {
				await edit(ctx, (b) => {
					const x = curId ? b.tasks.find((y) => y.id === curId) : undefined;
					return x ? void waitReviewGate(x, x.range?.to ?? gateStep, Date.now()) : false;
				});
			}
			listUpdated();
			// P1-2 2단계(옵트인, todo_title_model): id 있는 구조화 항목만 비동기로 제목 다듬기 (도구 응답 지연 0ms, request·status·removed 무변경)
			{
				const titleModel = String(userConfig().todo_title_model || "");
				const t2 = cur();
				const withId = (t2?.items || []).filter((it) => it.id);
				if (titleModel && withId.length) void refineTitles(titleModel, withId.map((it) => ({ id: it.id as string, text: it.text })), lastReq, ctx?.modelRegistry)
					.then((r) => {
						if (!r || !t2) return;
						return edit(ctx, (b) => {
							const x = b.tasks.find((y) => y.id === t2.id);
							if (!x) return false;
							if (r.taskTitle) x.title = r.taskTitle;
							for (const it of x.items) if (it.id && r.titles?.[it.id] && withId.some((o) => o.id === it.id && o.text === it.text)) it.title = r.titles[it.id]; // 글(text)은 그대로
						});
					}).then(() => showSteps(ctx)).catch(() => {});
			}
			const s = todoSummary(cur());
			const notes = todoNotes(read, sameTask ? prev : null, sameTask ? next : null, sameTask ? newlyRemoved : undefined);
			const paused = taskResult.paused;
			const newTaskNote = taskResult.note
				? ` · 새 작업 #${cur()?.no} (${taskResult.note}${mixed ? ". 앞 작업의 단계는 작업판에 있으니 이 목록에는 이 작업의 단계만 적어 주세요" : ""}. 앞 작업을 끝낼 일이면 사용자가 /todo 완료 ${(paused as Task)?.no})`
				: "";
			const rmNote = sameTask ? removedNotice(newlyRemoved) : "";
			return reply(
				`할 일 목록을 고쳤습니다 (끝남 ${s.done}/${s.total}${s.current ? `, 하는 중: ${s.current}` : ""})` +
					newTaskNote +
					(notes.length ? `\n확인할 것: ${notes.join(" / ")}` : "") +
					(rmNote ? `\n${rmNote}` : ""),
			);
		},
	});

	pi.registerCommand("todo", {
		description: "작업판 (모든 작업): 진행 중 작업 · /todo 이어서 N · /todo 완료 N · /todo 폐기 N · /todo open 브라우저로 보기 · /todo prune [일수] [--paused] 보관 이관",
		handler: async (args, ctx) => {
			const [w0, n0, ...more] = String(args || "").trim().split(/\s+/);
			const sub = (w0 || "").toLowerCase();
			const no = Number(String(n0 || "").replace(/^#/, ""));
			const byNo = () => (Number.isInteger(no) && no > 0 ? activeBoard().tasks.find((t) => t.no === no) : undefined);
			const usage = "사용법: /todo (진행 중 작업) · /todo 이어서 N · /todo 완료 N · /todo 폐기 N · /todo open (브라우저로 보기)";
			if (sub === "open" || sub === "열기") {
				if (workDir().remote) return ctx.ui.notify(`jupyter 모드의 작업판은 노트북에 있습니다: ${todoFile()}\ncode-server 의 API 키트에서 /todo open 으로 보세요`, "info");
				if (!existsSync(todoFile())) await edit(ctx, () => {});
				const file = todoFile();
				const opened = openTodo(file);
				if (!opened) return ctx.ui.notify(`여기서는 브라우저를 열 수 없습니다. 이 파일을 브라우저로 여세요: ${file}`, "warning");
				const r = await opened; // 편집기 탭(code-server)은 종료 코드 0 이어야 ok=true (닫힌 창 소켓을 가리키면 실패할 수 있음)
				if (r.ok && r.kind === "editor")
					return ctx.ui.notify(`작업판 파일을 편집기 탭에 열었습니다. Live Preview 확장이 있으면 편집기 오른쪽 위의 'Show Preview'(미리 보기) 단추를 누르세요. 작업판이 보이고 3초마다 새로 읽습니다: ${file}`, "info");
				if (r.ok) return ctx.ui.notify(`작업판을 브라우저로 엽니다 (창을 열어 두면 3초마다 새로 읽음): ${file}`, "info");
				return ctx.ui.notify(`여기서는 브라우저를 열 수 없습니다. 이 파일을 브라우저로 여세요: ${file}`, "warning");
			}
			if (!(await syncBoard(ctx, true))) return;
			// P2-1: /todo prune [일수] [--paused] — 일수 생략 시 board_keep_days. --paused 면 쉬는 중 작업도 그 일수(생략 시 1일) 이상 미갱신이면 즉시 dropped+이관
			if (sub === "prune" || sub === "보관") {
				const dayTok = [n0, ...more].find((x) => x && !x.startsWith("--")) || "";
				const paused = [n0, ...more].includes("--paused");
				let days = Number(userConfig().board_keep_days ?? 7);
				if (dayTok) {
					const d = Number(dayTok);
					if (!Number.isInteger(d) || d < 1) return ctx.ui.notify(`보관 일수 '${dayTok}' 이 잘못되었습니다 (1 이상의 정수만). ${usage}`, "warning");
					days = d;
				}
				const nowP = Date.now();
				let movedN = 0;
				const ok = await edit(ctx, async (b) => {
					const moved = pruneBoard(b, nowP, { board_keep_days: days, board_paused_stale_days: paused ? (dayTok ? days : 1) : 0, board_keep: userConfig().board_keep });
					movedN = moved.length;
					// P2-1: 이 자리에서 작업판이 있는 곳(로컬·원격)의 board-archive.json 에 기록하고, edit() 저장 단계의 자동 prune 이 같은 작업을 한 번 더 옮기지 않게 표시한다
					if (moved.length) { (b as any).keepDays = 0; await writeArchive(moved, workDir()); }
					return moved.length ? undefined : false;
				});
				if (!ok) return ctx.ui.notify("작업을 보관하지 못해 작업판을 그대로 두었습니다. board-archive.json 과 그 폴더에 쓸 수 있는지 확인해 주세요", "warning");
				return ctx.ui.notify(
					movedN
						? `종료 작업 ${movedN}건을 ${boardFile("board-archive.json")} (원격이면 그 폴더의 board-archive.json)으로 옮겼습니다. 되돌리려면 그 파일의 tasks 를 board.json 에 넣으세요`
						: `이관할 작업이 없습니다 (종료 ${days}일 이상${paused ? `, 쉬는 중 ${dayTok ? days : 1}일 이상` : ""})`,
					"info",
				);
			}
			if (["이어서", "계속", "resume", "완료", "done", "폐기", "drop", "clear", "지우기"].includes(sub)) {
				// clear·지우기: 지금 작업을 폐기 (2026-11-02.1 의 '목록 지우기')
				const t = sub === "clear" || sub === "지우기" ? cur() : byNo();
				if (!t) return ctx.ui.notify(sub === "clear" || sub === "지우기" ? "지금 작업이 없습니다 (/todo 로 진행 중 작업)" : `작업 #${n0 || "?"} 이(가) 작업판에 없습니다. ${usage}`, "warning");
				if (sub === "이어서" || sub === "계속" || sub === "resume") {
					if (!here(t)) {
						const mine = todoWhere();
						const linuxTask = isLinuxAbs(normCwd(t.cwd));
						const linuxMe = process.platform !== "win32";
						// 그 폴더로 가서 켜는 명령 (이 pi 가 Linux 이고 작업도 Linux 경로일 때. PC 의 jupyter 모드는 pi --jupyter 로 켜므로 붙이지 않음).
						//  같은 Linux 경로면 sameWhere 가 같은 곳으로 보므로 여기 오지 않음 (11-17.2 의 '같은 폴더인데 …' 힌트는 필요 없어짐)
						const cdHint = linuxMe && linuxTask ? `\n그 폴더에서 켜기: cd ${normCwd(t.cwd)} && pi` : "";
						// project 에는 이미 '노트북 ' 이 붙어 있음 (todoWhere)
						return ctx.ui.notify(
							`작업 #${t.no} 은(는) 다른 폴더의 작업입니다.\n` +
								`  작업: ${t.project} (${t.cwd})\n` +
								`  이 pi: ${mine.project} (${mine.cwd})${cdHint}`,
							"warning",
						);
					}
					const parsed = resumeRange(t, more.join(" "));
					if (parsed.error) return ctx.ui.notify(parsed.error, "warning");
					return await resumeTask(ctx, t, parsed.extra, parsed.range);
				}
				const drop = sub !== "완료" && sub !== "done";
				await setTaskState(ctx, t, drop ? "dropped" : "done");
				return ctx.ui.notify(`작업 #${t.no} 을(를) ${drop ? "폐기했습니다" : "완료로 옮겼습니다"} (작업판 완료 탭에 남음. 되돌리려면 /todo 이어서 ${t.no})`, "info");
			}
			if (sub && sub !== "목록" && sub !== "list") return ctx.ui.notify(usage, "warning");
			showSteps(ctx);
			const open = activeBoard()
				.tasks.filter(isOpen)
				.sort((a, b) => Number(b.id === curId) - Number(a.id === curId) || b.updated - a.updated);
			const line = (t: Task) => {
				const s = todoSummary(t);
				const where = here(t) ? "" : ` · ${t.project}`;
				const gate = t.gate ? ` · ${t.gate.state === "wait" ? "리뷰 대기" : t.gate.state === "fix" ? "리뷰에서 고칠 것" : "리뷰 통과"} (${t.gate.step}단계${t.gate.by ? ` · ${t.gate.by}` : ""})` : "";
				return `${t.id === curId ? "▶" : " "} #${t.no} ${cut(t.title || t.request || "(요청 글 없음)", 40)} — ${t.source === "plan" ? "계획" : "할 일"} ${s.done}/${s.total} · ${t.id === curId ? "지금 작업" : t.state === "paused" ? "쉬는 중" : "하는 중"}${gate}${rangeLabel(t)}${removedLabel(t)}${planHistoryLabel(t)}${where}`;
			};
			ctx.ui.notify(
				open.length
					? `진행 중 작업 ${open.length}개 (작업판: /todo open)\n${open.slice(0, 15).map(line).join("\n")}${open.length > 15 ? `\n  … 외 ${open.length - 15}개` : ""}\n${usage}`
					: `진행 중인 작업이 없습니다. pi 가 여러 단계 작업을 시작하거나 승인한 계획을 진행하면 생기고, 다른 작업으로 바꿔도 작업판에 남습니다 (${todoFile()})`,
				"info",
			);
		},
	});

	pi.registerCommand("mode", {
		description: "작업 모드: 계획(읽기만, 계획 후 승인) · 확인(바꿀 때마다 확인) · 자동(묻지 않음). /mode ask 처럼 바로 바꾸기",
		handler: async (args, ctx) => {
			const arg = String(args || "").trim().toLowerCase();
			let want: Mode | undefined = NAMES[arg];
			if (arg && !want) return ctx.ui.notify(`모드 이름: plan(계획) · ask(확인) · auto(자동)`, "warning");
			if (!want) {
				const opts: [string, Mode][] = [
					["계획: 읽기만 하고 계획부터 (승인하면 진행)", "plan"],
					["확인: 파일을 바꾸거나 명령을 실행할 때마다 확인", "ask"],
					["자동: 묻지 않고 실행 (위험한 명령만 확인)", "auto"],
				];
				const pick = await ctx.ui.select(`작업 모드 (지금: ${LABEL[mode]})`, opts.map((o) => o[0]));
				want = opts.find((o) => o[0] === pick)?.[1];
				if (!want) return;
			}
			const enteringPlan = want === "plan" && mode !== "plan";
			if (enteringPlan) before = mode;
			if (mode === "plan" && want !== "plan") await restorePlanModel(ctx);
			setMode(ctx, want);
			if (enteringPlan) await toPlanModel(ctx);
			ctx.ui.notify(`${LABEL[want]} 모드${want === "plan" ? ": 파일을 바꾸지 않고 계획부터 세웁니다" : want === "ask" ? ": 바꾸기 전에 내용을 보여 주고 묻습니다" : ": 묻지 않고 실행합니다 (위험한 명령만 확인)"}`, "info");
		},
	});

	/** 리뷰 시작: 리뷰 모델로 바꾸고 상태를 정한 뒤 보낼 글을 돌려줌 (지금 대화의 /review 와, /review --new 의 새 세션(새 확장)이 같이 씀) */
	async function startReview(ctx: any, scan: ReturnType<typeof parseReviewScan>, focus: string, fresh: boolean): Promise<string> {
		const cur = ctx.model;
		let use = cur;
		let prev: any = null;
		const want = reviewModel(cur);
		if (want && !(cur?.provider === want.provider && cur?.id === want.id)) {
			const m = ctx.modelRegistry?.find?.(want.provider, want.id);
			if (!m) ctx.ui.notify(`리뷰 모델 ${want.provider}/${want.id} 을(를) 모델 목록에서 찾지 못해 지금 모델(${cur?.id})로 리뷰합니다 (내 설정 파일의 review_model 확인)`, "warning");
			else {
				try {
					const ok = await (pi as any).setModel(m);
					if (ok === false) ctx.ui.notify(`리뷰 모델(${want.id})로 바꾸지 못해 지금 모델(${cur?.id})로 리뷰합니다 (그 모델의 로그인·인증 확인)`, "warning");
					else [use, prev] = [m, cur];
				} catch (e) {
					ctx.ui.notify(`리뷰 모델(${want.id})로 바꾸지 못해 지금 모델(${cur?.id})로 리뷰합니다: ${(e as Error).message}`, "warning");
				}
			}
		}
		const who = String(use?.name || use?.id || "지금 모델");
		const task = waitingGate();
		const gate = task?.gate?.state === "wait" ? { taskId: task.id, no: task.no, step: task.gate.step, text: gateStepText(task) } : undefined;
		// 중계 서버(이 PC 의 127.0.0.1)면 리뷰 뒤 /status 로 그 모델을 실제로 골랐는지 본다 (API 키트의 vLLM 등은 보지 않음)
		let statusUrl = "";
		try {
			const u = new URL(String(use?.baseUrl || ""));
			if (/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) statusUrl = `${u.origin}/status?session=${encodeURIComponent(SESSION)}`;
		} catch {}
		review = { phase: "running", kind: "review", prev, who, wantId: String(use?.id || ""), tools: 0, max: REVIEW_TOOLS_MAX, statusUrl, answer: "", focus, found: "", verified: "", checker: "", gate };
		// 다른 확장도 리뷰 중임을 봄: guard·hooks 는 묻지 않고(막는 것은 여기서), 완료 점검·사용량 제한 뒤 자동 다시 시도는 하지 않음
		(globalThis as any).__piReview = "running";
		ctx.ui.notify(`${who} 로 리뷰합니다${fresh ? " (새 대화)" : ""}${prev ? ` (끝나면 ${prev.id} 로 돌아옵니다)` : ""}. 리뷰하는 동안은 파일을 바꾸지 않습니다`, "info");
		return userAsk(reviewPrompt(scan, who, focus, fresh, gate), `(리뷰${fresh ? ", 새 대화" : ""}: ${who}${focus ? ` · ${focus}` : ""})`);
	}
	// /review --new 로 넘긴 리뷰: 새 세션을 열면 pi 가 확장을 새로 불러오므로 리뷰 모델·상태는 새 확장(여기)에서 정하고, 보내기는 withSession 이
	pi.on("session_start", async (event: any, ctx: any) => {
		const g = globalThis as any;
		const h = g.__piReviewFresh;
		if (!h || event?.reason !== "new" || Date.now() - h.t > 120_000) return;
		g.__piReviewFresh = null;
		g.__piReviewFreshSend = await startReview(ctx, h.scan, h.focus, true);
	});
	pi.registerCommand("review", {
		description:
			"리뷰: 바뀐 내용(git diff)을 모아 리뷰 모델(내 설정 review_model)로 한 번 검토하고, 원래 모델로 돌아와 고칠지 묻기. /review <볼 점>, 새 대화에서: /review --new",
		handler: async (args, ctx) => {
			if (!ctx.isIdle()) return ctx.ui.notify("pi 가 일하는 중입니다. 지금 요청이 끝난 뒤 다시 /review 해 주세요", "warning");
			if (review?.phase === "running") return ctx.ui.notify("리뷰가 이미 진행 중입니다", "info");
			let focus = String(args || "").trim();
			await syncBoard(ctx, true);
			if (/^(건너뛰기|skip)$/i.test(focus)) {
				const task = waitingGate();
				if (!task) return ctx.ui.notify("지금 폴더에 리뷰를 기다리는 단계가 없습니다", "warning");
				await edit(ctx, (b) => {
					const t = b.tasks.find((x) => x.id === task.id);
					return t ? void passReviewGate(t, Date.now(), "건너뜀") : false;
				});
				return ctx.ui.notify(`${task.gate!.step}단계 리뷰 관문을 건너뛰었습니다. 다음 요청에서 이어집니다`, "info");
			}
			const fresh = /^(--new|새 ?대화)(\s|$)/.test(focus);
			if (fresh) focus = focus.replace(/^(--new|새 ?대화)\s*/, "");
			// 바뀐 내용을 먼저 모은다 (모델을 바꾸기 전에: 여기서 실패해도 모델은 그대로)
			ctx.ui.notify("리뷰할 바뀐 내용을 모으는 중입니다...", "info");
			let out = "@@REVIEW nogit\n";
			try {
				out = (await runHere(REVIEW_SCAN, workDir(), 60000)).out;
			} catch {}
			const scan = parseReviewScan(out);
			if (!fresh) return void pi.sendUserMessage(await startReview(ctx, scan, focus, false));
			// 새 대화에서 리뷰 (2026-11-05, Claude Code 의 독립 리뷰를 보고): 앞 대화를 모르는 리뷰. 바뀐 내용을 모을 수 있을 때만
			if (scan.nogit || (!scan.status && !scan.diff && !scan.fresh))
				return ctx.ui.notify("새 대화 리뷰는 git 으로 바뀐 내용을 모을 수 있을 때만 됩니다 (새 대화는 앞 대화를 몰라 무엇을 바꿨는지 모름). 이 대화에서 하려면 /review", "warning");
			const g = globalThis as any;
			g.__piReviewFresh = { scan, focus, t: Date.now() };
			g.__piReviewFreshSend = null;
			g.__piSwitchQuiet = true; // 작업 기록(memory.ts)이 '요약을 남길까요' 를 묻지 않게
			try {
				const r = await ctx.newSession({
					withSession: async (c: any) => {
						const send = g.__piReviewFreshSend;
						g.__piReviewFreshSend = null;
						if (send) await c.sendUserMessage(send);
					},
				});
				if (r?.cancelled) ctx.ui.notify("새 세션을 열지 않았습니다. 다시: /review --new", "warning");
			} finally {
				g.__piReviewFresh = null;
				g.__piSwitchQuiet = false;
			}
		},
	});
}
