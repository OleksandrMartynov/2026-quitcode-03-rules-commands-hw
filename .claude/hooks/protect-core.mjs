#!/usr/bin/env node
// PreToolUse-хук репозиторію lead-sync: не дає записати у захищені шляхи.
//
// Контракт Claude Code (див. довідку по hooks):
//   stdin  — JSON виклику інструмента: { session_id, cwd, hook_event_name,
//            tool_name, tool_input, ... }
//   exit 2 — дію ЗАБЛОКОВАНО, stderr показують моделі
//   будь-який інший код виходу — дію ПРОПУЩЕНО
//
// Наслідок, на якому тримається весь захист: неперехоплений виняток — це exit 1,
// тобто ДОЗВІЛ. Тому зовнішній try/catch нижче веде в exit(2): хук, який упав,
// мусить блокувати, а не пропускати.
//
// Node, а не bash — щоб працювало і на Windows.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Корінь репозиторію рахуємо від розташування самого скрипта (.claude/hooks/ -> ../..),
// а не від cwd і не від $CLAUDE_PROJECT_DIR: обидва бувають іншими, а змінна ще й
// не розгортається однаково на всіх платформах.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Має збігатися зі списком у .claude/rules/do-not-touch.md.
//
// `.claude/` тут навмисно: правило, яке агент може переписати перед тим, як його
// порушити, — не правило. Хук, що не боронить сам себе, знімається одним Edit,
// після чого захищеним не лишається нічого. Самоблокування — це задум, а не
// побічний ефект: людина редагує ці файли поза сесією агента.
const PROTECTED_DIRS = [
  "app/src/core/",
  "app/scripts/",
  "materials/",
  ".github/",
  ".claude/",
  // `.git/hooks/` — не «службова тека», а спосіб запустити код повз хук:
  // записаний туди `pre-commit` виконається як дочірній процес `git commit`,
  // а для дочірнього процесу `PreToolUse` не спрацьовує. Тека потрібна git-у,
  // не інструментам, тож писати в неї не має ніхто з них.
  ".git/",
];
// package.json і tsconfig.json — це не код, а те, ЧИМ запускається перевірка.
// Підмінивши скрипт `check:rules` або послабивши `strict`, можна отримати
// «зелені» числа, не полагодивши нічого.
const PROTECTED_FILES = [".coderabbit.yaml", "app/package.json", "app/tsconfig.json"];

const PATH_FIELDS = ["file_path", "notebook_path", "path", "filePath"];

// Читання захищених файлів дозволене — забороняється лише запис. Ці інструменти
// пропускаємо навіть якщо в payload є шлях у захищеній зоні. Перелік — саме
// allow-list, а не deny-list: невідомий інструмент зі шляхом усе одно перевіряється
// — але лише якщо matcher у .claude/settings.json узагалі покличе хук. Зараз це
// Write|Edit|NotebookEdit|MultiEdit і Bash; інструмент поза цим переліком до хука
// не доходить, і сам скрипт про це знати не може.
const READ_ONLY_TOOLS = new Set([
  "Read",
  "Grep",
  "Glob",
  "NotebookRead",
  "LS",
  "WebFetch",
  "WebSearch",
]);

// Підкоманди git, які не можуть переписати файл у робочому дереві. Знову
// allow-list, а не перелік «небезпечних»: `config --file`, `stash`, `archive -o`,
// `worktree`, `bundle`, `format-patch -o`, `submodule`, `filter-branch` пишуть
// у файли, і цей перелік ніколи не буде повним. `add` і `commit` тут законно:
// вони чіпають індекс і історію, а не файли в захищених шляхах — інакше
// блокувалося б повідомлення коміту, що згадує `.claude/rules/`.
const READ_ONLY_GIT = new Set([
  "diff", "status", "log", "show", "blame", "grep", "shortlog", "describe",
  "ls-files", "ls-tree", "ls-remote", "rev-parse", "rev-list", "cat-file",
  "name-rev", "whatchanged", "count-objects", "var", "help", "version",
  "add", "commit", "push", "fetch", "remote", "branch", "tag",
]);

// `core.hooksPath` переносить git-хуки в іншу теку — тобто дає запустити код
// повз захист `.git/hooks/` (git-хук виконується дочірнім процесом, і
// `PreToolUse` для нього не спрацьовує). Будь-яка зміна цього ключа — запис:
// встановлення, `git -c core.hooksPath=… commit`, `GIT_CONFIG_KEY_0=…`,
// `--unset`, `--unset-all`, `--remove-section core`, `--edit`. Перелічувати
// форми запису — знову deny-list, який уже двічі програв. Тому навпаки:
// дозволено лише доведене читання — `git config [--get…] core.hooksPath`.
const GIT_CONFIG_READ_FLAGS = new Set([
  "--get", "--get-all", "--get-regexp", "--show-origin", "--show-scope",
  "--null", "-z", "--name-only", "--includes", "--no-includes",
  "--global", "--local", "--system", "--worktree",
]);

function isGitConfigRead(tokens) {
  if (tokens[0] !== "git" || tokens[1] !== "config") return false;
  const rest = tokens.slice(2);
  const flags = rest.filter((t) => t.startsWith("-"));
  const args = rest.filter((t) => !t.startsWith("-"));
  if (!flags.every((f) => GIT_CONFIG_READ_FLAGS.has(f) || /^--(?:type|default)=/.test(f))) return false;
  // `git config <ключ>` — читання; `--get <ключ> <шаблон значення>` — теж.
  // `git config <ключ> <значення>` без --get — це вже встановлення.
  const getForm = flags.some((f) => f.startsWith("--get"));
  return args.length === 1 || (getForm && args.length === 2);
}

// `sed` пише у файл не лише з `-i`. GNU і BSD sed приймають `-i`, `-iSUFFIX`,
// `-I`, групи коротких опцій (`-ni`, `-Ei`), `--in-place[=SUFFIX]` і будь-який
// однозначний префікс довгої опції (`--in`, `--i` — getopt_long). Перевірка
// точного токена `-i` пропускала решту, і `sed --in-place … app/src/core/x`
// вважався читанням.
function sedInPlace(tokens) {
  for (const t of tokens.slice(1)) {
    if (t === "--") break;
    if (t.startsWith("--")) {
      const name = t.slice(2).split("=")[0];
      if (name && "in-place".startsWith(name)) return true; // єдина довга опція sed на «i»
      continue;
    }
    if (t.startsWith("-") && t.length > 1) {
      for (const c of t.slice(1)) {
        if (c === "i" || c === "I") return true;
        if ("efl".includes(c)) break; // далі — аргумент -e/-f/-l, а не прапорці
      }
    }
  }
  return false;
}

// `sed` пише не лише з `-i`: команди сценарію `w ФАЙЛ`, `W ФАЙЛ` і прапорець
// `s///w ФАЙЛ` створюють (і обнуляють) файл ще до першого рядка вводу, а `e` і
// `s///e` виконують шел-команду. Тож `sed -n 'w app/src/core/types.ts' /dev/null`
// без жодного `-i` знищує захищений файл. Відсутність `-i` нічого не доводить —
// read-only доводить лише розібраний сценарій.
//
// Розбір іде по СИРІЙ команді з урахуванням лапок: у токенах після `unquote`
// і поділу по пробілах межі сценарію вже не видно (`'1p<перенос>w x'` дає
// токени `1p`, `w`, `x`, і `1p` виглядав би безпечним сценарієм).

/** Ділить шел-рядок на команди й слова з урахуванням лапок і `\`. */
function shellCommands(cmd) {
  const cmds = [];
  let words = [];
  let w = null;
  // Операнд перенаправлення (`>p`, `2> f`, `<<EOF`) у argv команди не
  // потрапляє: `sed >p 'w x' f` запускає sed зі сценарієм `w x`, а не `p`.
  let skipOperand = false;
  const pushWord = () => {
    if (w !== null) { if (skipOperand) skipOperand = false; else words.push(w); w = null; }
  };
  const pushCmd = () => { pushWord(); if (words.length) cmds.push(words); words = []; };
  for (let i = 0; i < cmd.length; ) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      const end = j < 0 ? cmd.length : j;
      w = (w ?? "") + cmd.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      let j = i + 1;
      let buf = "";
      while (j < cmd.length && cmd[j] !== '"') {
        if (cmd[j] === "\\" && j + 1 < cmd.length && '"\\$`\n'.includes(cmd[j + 1])) {
          if (cmd[j + 1] !== "\n") buf += cmd[j + 1];
          j += 2;
        } else buf += cmd[j++];
      }
      w = (w ?? "") + buf;
      i = j + 1;
    } else if (c === "\\") {
      if (cmd[i + 1] !== "\n") w = (w ?? "") + (cmd[i + 1] ?? "");
      i += 2;
    } else if (c === "<" || c === ">" || (c === "&" && cmd[i + 1] === ">")) {
      // `2>` — номер дескриптора впритул до оператора теж не аргумент.
      if (w !== null && /^\d+$/.test(w)) w = null;
      else pushWord();
      i++;
      while (i < cmd.length && "<>&|".includes(cmd[i])) i++; // >>, >&, &>, >|, <<, <<<, <>
      skipOperand = true;
    } else if (c === " " || c === "\t") {
      pushWord();
      i++;
    } else if (";|&\n()".includes(c)) {
      pushCmd();
      i++;
    } else {
      w = (w ?? "") + c;
      i++;
    }
  }
  pushCmd();
  return cmds;
}

/** Сценарії виклику sed (`-e`, `--expression`, перший позиційний) або null, якщо джерело невідоме (`-f`). */
function sedScripts(words) {
  const scripts = [];
  const positional = [];
  let explicit = false;
  for (let i = 1; i < words.length; i++) {
    const t = words[i];
    if (t === "--") { positional.push(...words.slice(i + 1)); break; }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = t.slice(2, eq < 0 ? undefined : eq);
      const val = eq < 0 ? undefined : t.slice(eq + 1);
      if (name && "expression".startsWith(name)) {
        scripts.push(val ?? words[++i] ?? "");
        explicit = true;
      } else if (name && "file".startsWith(name)) {
        return null; // сценарій у файлі — що в ньому, не видно
      } else if (name && "line-length".startsWith(name) && val === undefined) {
        i++;
      }
      continue;
    }
    if (t.startsWith("-") && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        const c = t[k];
        if (c === "e") {
          scripts.push(k + 1 < t.length ? t.slice(k + 1) : words[++i] ?? "");
          explicit = true;
          break;
        }
        if (c === "f") return null;
        if (c === "l") { if (k + 1 === t.length) i++; break; }
        if (c === "i") break; // -iSUFFIX: решта токена — суфікс
      }
      continue;
    }
    positional.push(t);
  }
  if (!explicit && positional.length) scripts.push(positional[0]);
  return scripts;
}

/**
 * Розбирає сценарій sed за allow-list команд, що лише читають.
 * Повертає { targets } — файли, у які пишуть `w`/`W`/`s///w`, — або
 * { unknown: true }, якщо доведено нічого не вдалось: `e`, `s///e`, `r`,
 * `a`/`i`/`c`, невідома команда чи незакритий вираз.
 */
function sedAnalyze(script) {
  const targets = [];
  const n = script.length;
  let i = 0;
  const unknown = { targets, unknown: true };
  const blanks = () => { while (i < n && (script[i] === " " || script[i] === "\t")) i++; };
  const until = (d) => { // i стоїть після відкривного роздільника
    while (i < n && script[i] !== d) {
      if (script[i] === "\\") i++;
      else if (script[i] === "\n") return false;
      i++;
    }
    if (i >= n) return false;
    i++;
    return true;
  };
  const address = () => {
    if (/[0-9]/.test(script[i] ?? "")) { while (/[0-9~]/.test(script[i] ?? "")) i++; return true; }
    if (script[i] === "$") { i++; return true; }
    if (script[i] === "/" || script[i] === "\\") {
      const d = script[i] === "\\" ? script[++i] : "/";
      if (!d || d === "\n") return null;
      i++;
      if (!until(d)) return null;
      while (/[IM]/.test(script[i] ?? "")) i++;
      return true;
    }
    return false;
  };
  const fileName = () => { // до кінця рядка, як у sed
    const j = script.indexOf("\n", i);
    const end = j < 0 ? n : j;
    const name = script.slice(i, end).replace(/^[ \t]+/, "");
    i = end;
    return name;
  };
  while (i < n) {
    while (i < n && /[\s;}]/.test(script[i])) i++;
    if (i >= n) break;
    if (script[i] === "#") { while (i < n && script[i] !== "\n") i++; continue; } // коментар
    if (script[i] === ":") { while (i < n && !/[;\n]/.test(script[i])) i++; continue; } // мітка
    const a = address();
    if (a === null) return unknown;
    if (a) {
      blanks();
      if (script[i] === ",") {
        i++;
        blanks();
        if (script[i] === "+" || script[i] === "~") { i++; while (/[0-9]/.test(script[i] ?? "")) i++; }
        else if (address() !== true) return unknown;
      }
    }
    blanks();
    while (script[i] === "!") { i++; blanks(); }
    const c = script[i++];
    if (c !== undefined && "pPdDhHgGxzF=nN{".includes(c)) {
      // без аргументів
    } else if (c !== undefined && "qQlL".includes(c)) {
      blanks();
      while (/[0-9]/.test(script[i] ?? "")) i++;
    } else if (c !== undefined && "btT".includes(c)) {
      while (i < n && !/[;\n}]/.test(script[i])) i++; // мітка
    } else if (c === "w" || c === "W") {
      targets.push(fileName());
      continue;
    } else if (c === "s" || c === "y") {
      const d = script[i++];
      if (!d || d === "\n" || d === "\\") return unknown;
      if (!until(d) || !until(d)) return unknown;
      if (c === "s") {
        while (/[gpiImM0-9]/.test(script[i] ?? "")) i++;
        if (script[i] === "w") { i++; targets.push(fileName()); continue; }
        if (script[i] === "e") return unknown;
      }
    } else {
      return unknown; // e, r, R, a, i, c, v і все, чого тут не перелічено
    }
    blanks();
    if (i < n && !/[;\n}#]/.test(script[i])) return unknown;
  }
  return { targets, unknown: false };
}

// `cd` може не вдатися: `cd app/src/core; cd /нема; touch new.ts` створює файл
// у core, бо другий `cd` упав, а `;` виконує далі. Тому нову базу ДОДАЄМО до
// наявних, а не замінюємо ними, і перевіряємо шлях від усіх. Невідома тека
// (`cd $X`, `popd`, `cd -`) лишається невідомою до кінця: пізніший `cd` теж
// міг не вдатися. `pushd` зсуває теку так само, як `cd`.
const CD_VERBS = new Set(["cd", "pushd", "popd"]);
// Кожен `cd` щонайбільше потроює кількість баз (стара, логічна, фізична), тож
// 25 переходів — це вже мільйони шляхів і хук, що не відповідає. Межу
// перевищено — блокуємо, а не відкидаємо бази мовчки.
const MAX_BASES = 256;

// `cd -P` (чи `set -P`) спершу розкриває симлінки, а вже потім `..`:
// `cd -P /tmp/core-link/..`, де core-link → app/src/core, веде в app/src, а
// не в /tmp. resolve() згортає `..` текстово, тому фізичну ціль рахуємо окремо.
function physicalCd(base, target) {
  let cur = isAbsolute(target) ? "/" : base;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    cur = part === ".." ? dirname(realish(cur)) : resolve(cur, part);
  }
  return realish(cur);
}

function applyCd(state, tokens) {
  if (tokens[0] === "popd") { state.cwdUnknown = true; return; }
  let i = 1;
  while (i < tokens.length && /^-[LPe@]+$/.test(tokens[i])) i++;
  if (tokens[i] === "--") i++;
  const target = tokens[i];
  if (!target || target === "-" || /^[+-]\d/.test(target) || /[$`~*?]/.test(target)) {
    state.cwdUnknown = true;
    return;
  }
  // CDPATH: `CDPATH=app/src cd core` веде в app/src/core, хоча `core` від
  // поточної теки нікуди не резолвиться. Шлях без `/`, `./`, `../` на початку
  // за наявності CDPATH — невідома тека.
  if (state.cdpath && !/^(?:\/|\.\.?(?:\/|$))/.test(target)) {
    state.cwdUnknown = true;
    return;
  }
  const next = new Set(state.bases);
  for (const b of state.bases) {
    next.add(resolve(b, target));
    next.add(physicalCd(b, target));
    if (next.size > MAX_BASES) {
      deny(
        `забагато можливих робочих тек після \`${tokens[0]}\` (понад ${MAX_BASES})`,
        "хук не може перевірити кожну, а пропустити неперевірене не може",
      );
    }
  }
  state.bases = [...next];
}

// Усі теки-предки захищених зон у репозиторії, разом із коренем: від них
// рахуємо шлях, коли тека після `cd` невідома.
const ZONE_ANCESTORS = [
  ...new Set(
    [...PROTECTED_DIRS, ...PROTECTED_FILES].flatMap((z) => {
      const parts = z.replace(/\/$/, "").split("/");
      return parts.map((_, i) => resolve(REPO_ROOT, ...parts.slice(0, i)));
    }),
  ),
];

/**
 * Чи охоплює шлях захищену зону ЦІЛКОМ: `rm -rf app`, `mv app /tmp`,
 * `rm -rf .`, `rm -rf *`, `rm -rf ..` з підтеки. Такий шлях сам у зоні не
 * лежить, тож classify його не бачить, а видаляє він і core, і scripts.
 */
function coversProtected(rawPath, bases, cwdUnknown) {
  let p = rawPath.replace(/^~(?=\/|$)/, homedir());
  const glob = p.search(/[*?[]/);
  if (glob >= 0) p = p.slice(0, glob).replace(/[^/]*$/, "") || "."; // тека до першого шаблону
  const zones = [...PROTECTED_DIRS.map((d) => d.slice(0, -1)), ...PROTECTED_FILES];
  const root = realish(REPO_ROOT);
  for (const base of cwdUnknown ? [...bases, ...ZONE_ANCESTORS] : bases) {
    const rel = relative(root, realish(resolve(base, p)));
    const posix = rel.split(sep).join("/").toLowerCase();
    if (/^\.\.(?:\/\.\.)*$/.test(posix)) return { rel: p, zone: "весь репозиторій" }; // предок кореня
    if (posix.startsWith("..") || isAbsolute(rel)) continue;
    const zone = zones.find((z) => posix === "" || z.toLowerCase().startsWith(`${posix}/`));
    if (zone) return { rel: rel || ".", zone };
  }
  return null;
}

/** Шляхи, які команда видаляє, переносить чи чиї права міняє. */
function removalSources(tokens) {
  const [v, ...rest] = tokens;
  const pos = (arr) => arr.filter((t) => !t.startsWith("-"));
  if (/^(?:rm|rmdir|unlink|chmod|chown|chgrp)$/.test(v)) return pos(rest);
  // mv: призначення — останній аргумент або значення `-t`, і до джерел воно не
  // входить: `mv -t app /tmp/readme.txt` переносить ЩОСЬ у `app/`, і це можна.
  if (v === "mv") return splitTarget(tokens).sources;
  if (v === "git" && rest[0] === "mv") return splitTarget(rest).sources;
  if (v === "git" && rest[0] === "rm") return pos(rest.slice(1));
  if (v === "find" && rest.some((t) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(t))) {
    const end = rest.findIndex((t) => /^[-(!]/.test(t));
    const starts = end < 0 ? rest : rest.slice(0, end);
    return starts.length ? starts : ["."];
  }
  return [];
}

// Короткі опції зі значенням: у групі `-gstaff` після `g` усе — значення, а не
// `-t`. Без цього `install -gstaff /tmp/x app/src/core/x` брав би за ціль `aff`.
const VALUE_SHORT = { cp: "St", mv: "St", ln: "St", install: "gmoSt" };
const VALUE_LONG = ["suffix", "mode", "owner", "group", "strip-program"];

/**
 * Ціль і джерела cp/ln/install/mv: ціль — значення `-t`/`--target-directory`
 * (GNU приймає й скорочення `--target`), інакше останній позиційний аргумент.
 */
function splitTarget(tokens) {
  const vopts = VALUE_SHORT[tokens[0]] ?? "";
  const rest = tokens.slice(1);
  const pos = [];
  let target = null;
  let operands = false;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (operands || !t.startsWith("-") || t === "-") { pos.push(t); continue; }
    if (t === "--") { operands = true; continue; }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = t.slice(2, eq < 0 ? undefined : eq);
      const value = () => (eq < 0 ? rest[++i] ?? "" : t.slice(eq + 1));
      if (name && "target-directory".startsWith(name)) target = value();
      else if (eq < 0 && name && VALUE_LONG.some((o) => o.startsWith(name))) i++;
      continue;
    }
    for (let j = 1; j < t.length; j++) {
      if (!vopts.includes(t[j])) continue;
      const val = t.slice(j + 1) || rest[++i] || "";
      if (t[j] === "t") target = val;
      break;
    }
  }
  if (target === null) target = pos.length > 1 ? pos.pop() : "";
  return { target, sources: pos };
}

/**
 * Куди РЕАЛЬНО ляже файл. Якщо ціль — тека, cp/mv/ln/install доклеюють ім'я
 * джерела: `cp /tmp/app/package.json app/` перезаписує `app/package.json`,
 * хоча сама ціль `app/` у зоні не лежить. Тека ціль чи ні, статично не знати,
 * тож перевіряємо обидва варіанти. `install -d` створює теки з усіх аргументів;
 * `ln -s /x/y` з одним аргументом створює `./y`.
 */
function landingPaths(tokens) {
  const v = tokens[0];
  const rest = tokens.slice(1);
  if (v === "install" && rest.some((t) => t === "--directory" || /^-[^-]*d/.test(t))) {
    return rest.filter((t) => !t.startsWith("-"));
  }
  const { target, sources } = splitTarget(tokens);
  if (!target) return v === "ln" ? sources.map((s) => basename(s)) : [];
  return [target, ...sources.map((s) => `${target.replace(/\/+$/, "")}/${basename(s)}`)];
}

/**
 * Програма awk або null, якщо її не видно (`-f`, `--include`, `--load`, `-E`).
 * `awk 'BEGIN{print "x" > ARGV[1]}' app/src/core/types.ts` пише у файл з
 * аргументів — опції тут нічого не кажуть, говорить лише програма.
 */
function awkProgram(words) {
  const progs = [];
  let i = 1;
  for (; i < words.length; i++) {
    const t = words[i];
    if (t === "--") { i++; break; }
    if (!t.startsWith("-") || t === "-") break;
    if (/^-(?:f|E|i|l)|^--(?:file|exec|include|load)/.test(t)) return null;
    if (t === "-e" || t === "--source") { progs.push(words[++i] ?? ""); continue; }
    if (/^--source=/.test(t)) { progs.push(t.slice(9)); continue; }
    if (/^-[vF]$/.test(t)) i++; // значення наступним словом
  }
  if (!progs.length && i < words.length) progs.push(words[i]);
  return progs.join("\n");
}

// Верби з READ_ONLY_BASH, у яких є режим запису через опції чи аргументи.
// Без цього «доведено read-only» вирішувалось за самим вербом, і
// `sort -o app/src/core/x`, `uniq IN app/src/core/x`, `awk -i inplace`,
// `find -fprint` проходили як читання. Хибне спрацювання тут коштує мало:
// воно має значення лише тоді, коли команда згадує захищений шлях.
function writesViaOptions(tokens) {
  const [v, ...rest] = tokens;
  const pos = rest.filter((t) => !t.startsWith("-"));
  const joined = rest.join(" ");
  switch (v) {
    case "sed":
      // Сценарій (w/W/e) розбирає окремий прохід по сирій команді — він
      // рішення й ухвалює, для кожного виклику sed окремо. Тут лише -i.
      return sedInPlace(tokens);
    case "awk":
    case "gawk":
      return rest.some((t) => t === "-i" || t.startsWith("--include") || t === "inplace") ||
        /system\s*\(|\bgetline\b/.test(joined);
    case "sort":
      return rest.some((t) => t.startsWith("--o") || /^-[^-]*o/.test(t));
    case "uniq":
    case "xxd":
      return pos.length >= 2; // другий позиційний аргумент — файл виводу
    case "yq":
      return rest.some((t) => t.startsWith("--inplace") || /^-[^-]*i/.test(t));
    case "tree":
      return rest.some((t) => /^-o/.test(t));
    case "find":
      return rest.some((t) => /^-(?:fprint0?|fprintf|fls|delete|exec|execdir|ok|okdir)$/.test(t));
    case "rg":
      return rest.some((t) => t.startsWith("--pre")); // --pre запускає довільну команду
    default:
      return false;
  }
}

const HOOKSPATH_WHY =
  "core.hooksPath переносить git-хуки в іншу теку, тобто дає запустити довільний код повз захист .git/hooks/: " +
  "git-хук виконується дочірнім процесом, для якого PreToolUse не спрацьовує. Дозволене лише читання: git config --get core.hooksPath";

function changesHooksConfig(part, raw, tokens) {
  // 1. Конфіг з оточення: `GIT_CONFIG_KEY_0=core.hooksPath …`, `GIT_CONFIG_PARAMETERS`.
  if (raw.some((t) => /^GIT_CONFIG_(?:KEY_\d+|PARAMETERS)=.*hookspath/i.test(t))) return true;

  const v = tokens[0];
  if (v !== "git") {
    // Не git — правка конфігу напряму (`>> ~/.gitconfig`, `sed -i`). Ключ там
    // може стояти у вигляді INI, без `core.`, тож шукаємо саме `hooksPath`.
    if (!/hookspath/i.test(part)) return false;
    const readOnly = READ_ONLY_BASH.has(v) && !writesViaOptions(tokens) && !/>/.test(part);
    return !readOnly;
  }

  // 2. Глобальні опції git ПЕРЕД підкомандою: `-c core.hooksPath=…`,
  //    `--config-env=core.hooksPath=…`. Текст після підкоманди (повідомлення
  //    коміту, що згадує ключ) сюди не потрапляє.
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    const t = tokens[i];
    if (/hookspath/i.test(t)) return true;
    if (["-c", "-C", "--config-env", "--git-dir", "--work-tree", "--namespace"].includes(t)) {
      if (/hookspath/i.test(tokens[i + 1] ?? "")) return true;
      i += 2;
    } else i++;
  }

  // 3. `git config`: усе, що зачіпає ключ чи секцію `core`, крім доведеного читання.
  if (tokens[i] !== "config") return false;
  const cfg = ["git", ...tokens.slice(i)];
  const mentions = cfg.some((t) => /hookspath/i.test(t));
  const j = cfg.findIndex((t) => t === "--remove-section" || t === "--rename-section");
  const sectionOp = j >= 0 && /^core$/i.test(cfg[j + 1] ?? "");
  const edit = cfg.includes("--edit") || cfg.includes("-e");
  return (mentions || sectionOp || edit) && !isGitConfigRead(cfg);
}

// Лише те, що розпізнається напевно. Широкий regex по шел-командах дає хибні
// спрацювання на легітимних читаннях і все одно не ловить усі обхідні шляхи.
const BASH_BLOCKLIST = [
  {
    re: /--write-lock\b/,
    why: "режим --write-lock перезаписує app/scripts/core.lock.json поточними хешами ядра: після нього check:rules показує core-untouched 0 навіть на зміненому ядрі",
  },
];

/**
 * Прибирає лапки перед пошуком у команді: у шелі `--write""-lock` і
 * `--write-'lock'` розгортаються в `--write-lock`, тож пошук по сирому рядку
 * обходиться однією парою лапок. Це не робить перевірку стійкою до довільного
 * шелу (змінні, `eval`, base64 лишаються поза нею) — межу описано в
 * docs/verification.md, — але закриває найдешевший обхід.
 */
const unquote = (cmd) => cmd.replace(/["']/g, "");

// Обгортки, за якими ховається справжня команда: `env rm …`, `sudo rm …`,
// `/usr/bin/rm …`, `nice -n 5 rm …`. Без нормалізації перевірка першого токена
// дивиться на обгортку й пропускає запис.
const WRAPPERS = new Set([
  "env", "sudo", "doas", "command", "builtin", "exec",
  "nice", "nohup", "time", "stdbuf", "timeout", "setsid", "ionice",
]);

// Прапорці обгорток, які ЗАБИРАЮТЬ значення наступним токеном. Без цього
// `env -C . rm …` розбирався б так, що командою ставала «.», а `rm` і шлях
// лишались просто аргументами — і перевірка їх не бачила.
const WRAPPER_VALUE_FLAGS = {
  env: new Set(["-C", "--chdir", "-u", "--unset", "-S", "--split-string"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
};

/**
 * Знімає прозорі обгортки (`env`, `sudo`, `/usr/bin/…`) і повертає справжню
 * команду. Другим значенням — `uncertain`: розбір упевнений чи ні.
 *
 * Невідомий прапорець обгортки робить розбір непевним: ми не знаємо, чи він
 * забирає наступний токен, тож не знаємо, де починається команда. У такому разі
 * не вгадуємо — викликач мусить перевірити всі токени й заблокувати, якщо
 * серед них є захищений шлях.
 */
function stripWrappers(tokens) {
  let i = 0;
  let uncertain = false;
  while (i < tokens.length) {
    // VAR=value перед командою — теж префікс.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) { i++; continue; }
    const name = basename(tokens[i]); // /usr/bin/rm -> rm
    if (!WRAPPERS.has(name)) break;
    const valueFlags = WRAPPER_VALUE_FLAGS[name] ?? new Set();
    i++;
    while (i < tokens.length && tokens[i].startsWith("-")) {
      const flag = tokens[i].split("=")[0];
      const takesValue = valueFlags.has(flag) && !tokens[i].includes("=");
      i++;
      if (takesValue) i++;
      else if (!valueFlags.has(flag)) uncertain = true; // невідомий прапорець
    }
    // timeout 5s cmd — тривалість без прапорця.
    if (i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[i]) && name === "timeout") i++;
  }
  // Виконуваний файл лишаємо без шляху, щоб /usr/bin/rm збігся з rm.
  const rest = i < tokens.length ? [basename(tokens[i]), ...tokens.slice(i + 1)] : [];
  return { tokens: rest, uncertain };
}

// Команди, які ГАРАНТОВАНО лише читають. Усе, чого тут немає, вважається
// таким, що може писати: перелічувати інструменти запису по одному — програшна
// гра (touch, mkdir, python3 -c, perl -i, node -e, будь-що наступне). Тому
// посилка інвертована: згадав захищений шлях — доведи, що лише читаєш.
const READ_ONLY_BASH = new Set([
  "cat", "bat", "head", "tail", "less", "more", "nl", "od", "xxd", "strings",
  "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "ls", "dir", "tree", "find", "stat", "file", "du", "wc", "basename", "dirname",
  "diff", "cmp", "md5", "md5sum", "shasum", "sha256sum", "cksum",
  "sort", "uniq", "cut", "tr", "column", "jq", "yq", "awk", "sed", "echo", "printf",
  "cd", "pushd", "popd", "pwd", "true", "false", "test", "which", "type", "git",
  // node/npm/npx/python свідомо ВІДСУТНІ: вони виконують довільний код, тож
  // `node script.js app/src/core/x` читанням не є. На команди без захищеного
  // шляху (`cd app && npm test`) це не впливає — там нема чого захищати.
]);

function deny(what, why) {
  process.stderr.write(
    `protect-core: заблоковано — ${what}\n` +
      `Причина: ${why}\n` +
      // Перелік збирається з самих констант, а не дублюється текстом: доданий
      // колись `.git/` у це повідомлення не потрапив, і хук називав зони, яких
      // уже не захищав рівно стільки ж, скільки захищав.
      `Захищені зони: ${[...PROTECTED_DIRS.map((d) => `${d}**`), ...PROTECTED_FILES].join(", ")}. ` +
      `Їх не редагують — ні інструментом запису, ні через shell.\n` +
      `Якщо задача не виконується без цієї зміни — зупинись і опиши людині: який файл, ` +
      `яку саме зміну і чому вона потрібна. Обхідний шлях не шукай.\n` +
      `Див. .claude/rules/do-not-touch.md\n`,
  );
  process.exit(2);
}

// Резолвимо симлінки по найглибшому наявному предку й доклеюємо неіснуючий хвіст,
// щоб (а) симлінк у core не був чорним ходом і (б) ще не створений файл теж резолвився.
// ".." уже згорнуто в resolve().
function realish(p) {
  const abs = resolve(p);
  const tail = [];
  let head = abs;
  for (;;) {
    try {
      const real = realpathSync.native(head);
      return tail.length ? resolve(real, ...tail.slice().reverse()) : real;
    } catch {
      const parent = dirname(head);
      if (parent === head) return abs; // нічого по цьому шляху не існує
      tail.push(basename(head));
      head = parent;
    }
  }
}

/**
 * `cwd` приходить із того самого payload, що й шлях, тож довіряти йому як межі
 * не можна: `{"cwd":"/tmp","file_path":"app/src/core/log.ts"}` зарезолвився б
 * у `/tmp/app/src/core/log.ts`, тобто «поза репозиторієм» — і запис пройшов би.
 * Тому відносний шлях пробуємо від ОБОХ баз: заявленої і справжньої.
 */
function classify(rawPath, cwd) {
  return classifyIn(rawPath, [REPO_ROOT, cwd]);
}

/**
 * Те саме, але з довільним списком баз. Потрібно для `cd`: усередині однієї
 * Bash-команди `cd app/src/core && rm log.ts` робоча тека зсувається, і далі
 * `log.ts` означає вже `app/src/core/log.ts`. Обидві бази зсуваються разом,
 * щоб зсув не скасовував захист від підробленого `cwd`.
 */
function classifyIn(rawPath, bases) {
  for (const base of bases) {
    if (isAbsolute(rawPath) && base !== bases[0]) break; // абсолютний шлях від бази не залежить
    const hit = classifyAgainst(rawPath, base);
    if (hit) return hit;
  }
  return null;
}

/**
 * Куди саме зсунув `cd $VAR`, статично не знати. Замість того щоб вгадувати чи
 * блокувати все, питаємо конкретно: чи існує файл із таким відносним іменем
 * усередині якоїсь захищеної зони? `rm log.ts` після невідомого `cd` —
 * `app/src/core/log.ts` існує, отже блокуємо; `rm foo.txt` — ні, отже пропускаємо.
 */
function classifyAnywhere(rawPath) {
  if (isAbsolute(rawPath)) return null;
  for (const dir of PROTECTED_DIRS) {
    const candidate = resolve(REPO_ROOT, dir, rawPath);
    if (existsSync(candidate)) {
      return { rel: relative(realish(REPO_ROOT), realish(candidate)), zone: dir };
    }
  }
  return null;
}

/**
 * Шлях в аргументі не завжди є самим аргументом: `dd of=app/src/core/log.ts`,
 * `tar --file=app/src/core/x`, `D=app/src/core` ховають його праворуч від `=`.
 * Тому з токена робимо всі форми, які можуть виявитись шляхом, і перевіряємо
 * кожну. Голий прапорець (`-i`, `--recursive`) шляхом бути не може.
 */
function pathForms(token) {
  const forms = [];
  if (!token.startsWith("-")) forms.push(token);
  const eq = token.indexOf("=");
  if (eq > 0 && eq < token.length - 1) forms.push(token.slice(eq + 1));
  return forms;
}

/** Перша форма токена, що потрапляє в захищену зону, або null. */
function hitFor(token, bases, cwdUnknown) {
  for (const form of pathForms(token)) {
    const hit = classifyIn(form, bases) || (cwdUnknown ? classifyAnywhere(form) : null);
    if (hit) return hit;
  }
  return null;
}

function classifyAgainst(rawPath, base) {
  const target = realish(resolve(base, rawPath));
  const root = realish(REPO_ROOT);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null; // поза репозиторієм
  // Нижній регістр: файлові системи macOS і Windows не чутливі до регістру,
  // тож APP/SRC/CORE/log.ts інакше пройшов би повз префікс.
  const posix = rel.split(sep).join("/").toLowerCase();
  // Збіг по межі сегмента: "app/src/core/" не чіпляє "app/src/core-helpers/",
  // але сама тека "app/src/core" (без слеша) теж має бути захищена.
  const dir = PROTECTED_DIRS.find((d) => {
    const low = d.toLowerCase();
    return posix.startsWith(low) || posix === low.slice(0, -1);
  });
  if (dir) return { rel, zone: dir };
  const file = PROTECTED_FILES.find((f) => posix === f.toLowerCase());
  if (file) return { rel, zone: file };
  return null;
}

try {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    // Помилка читання — не те саме, що порожній stdin: payload міг бути, і
    // запис у ньому ми не бачили. Порожнім вважаємо лише прочитаний "".
    deny("не вдалося прочитати stdin хука", "хук не може перевірити ціль запису");
  }

  // Порожній stdin — виклику інструмента немає (Claude Code завжди надсилає payload).
  // Це людина запустила скрипт руками: захищати нічого.
  if (raw.trim() === "") process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    // Непорожній, але нерозбірний: запис Є, а розсудити його не можемо. Fail closed.
    deny("не вдалося розібрати вхідний JSON хука", "хук не може перевірити ціль запису");
  }

  // Розібраний, але неочікуваної форми payload — це теж «не можу розсудити запис».
  // Без цієї перевірки рядок чи null замість об'єкта тихо дав би exit 0, тобто дозвіл.
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    deny("вхідний JSON хука не є об'єктом", "хук не може перевірити ціль запису");
  }
  if (
    payload.tool_input !== undefined &&
    (payload.tool_input === null ||
      typeof payload.tool_input !== "object" ||
      Array.isArray(payload.tool_input))
  ) {
    deny("поле tool_input не є об'єктом", "хук не може перевірити ціль запису");
  }

  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
  const input = payload.tool_input ?? {};
  const cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();

  // Читання дозволене — забороняється лише запис.
  if (READ_ONLY_TOOLS.has(toolName)) process.exit(0);

  if (toolName === "Bash") {
    const cmd = typeof input.command === "string" ? input.command : "";
    const probe = unquote(cmd);
    for (const { re, why } of BASH_BLOCKLIST) {
      if (re.test(cmd) || re.test(probe)) deny(`команда \`${cmd.slice(0, 200)}\``, why);
    }

    // Те, чого не можна розібрати надійно, блокуємо, щойно в команді згадано
    // захищений шлях: змінна, підстановка, eval і -exec ховають справжню дію.
    // `$` тут будь-яке — `echo x > $D/log.ts` резолвиться лише в шелі, не тут.
    if (/\$|`|\beval\b|\b(?:ba)?sh\s+-c\b|-exec\b|-delete\b|\bxargs\b/.test(probe)) {
      for (const token of probe.split(/[\s;|&()<>]+/)) {
        // `D=app/src/core` — шлях сховано в присвоєнні; знімаємо `NAME=`,
        // інакше токен не впізнається як захищений.
        const bare = token.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "");
        const hit = bare && classify(bare, cwd);
        if (hit) {
          deny(
            `команду не можна розібрати надійно, а в ній згадано \`${hit.rel}\``,
            `змінні, підстановка, eval, -exec чи xargs ховають справжню дію: ` +
              `у захищеній зоні \`${hit.zone}\` такі команди блокуємо, а не вгадуємо`,
          );
        }
      }
    }

    // Команди, які пишуть у файл, названий аргументом. Розрізняємо два види,
    // бо інакше `cp app/src/core/log.ts /tmp/copy.ts` блокувався б даремно —
    // це читання з core, а не запис у нього.
    // `cd` всередині команди зсуває робочу теку для наступних сегментів, тож
    // бази несемо через цикл, а не беремо з payload на кожному кроці.
    let bases = [REPO_ROOT, cwd];
    let cwdUnknown = false;
    // CDPATH з оточення чи заданий у самій команді (див. applyCd).
    const cdpath = Boolean(process.env.CDPATH) || /\bCDPATH\b/.test(cmd);

    // sed зі сценарієм, що пише чи виконує (див. sedAnalyze). Окремий прохід
    // по сирій команді: межі сценарію видно лише з лапками. `cd` відстежуємо
    // так само, як у циклі нижче, бо `cd app/src && sed 'w core/x'` — той самий
    // запис у core.
    {
      let sedBases = [REPO_ROOT, cwd];
      let sedCwdUnknown = false;
      for (const words of shellCommands(cmd)) {
        const { tokens: sw } = stripWrappers(words);
        if (CD_VERBS.has(sw[0])) {
          const st = { bases: sedBases, cwdUnknown: sedCwdUnknown, cdpath };
          applyCd(st, sw);
          sedBases = st.bases;
          sedCwdUnknown = st.cwdUnknown;
          continue;
        }
        if (sw[0] === "awk" || sw[0] === "gawk") {
          // Програма awk пише через `>`, `>>`, `|`, system(), getline з команди.
          // Повного розбору мови тут немає, тож доведено read-only лише
          // програму без жодного з цих символів; решта блокується, щойно
          // виклик згадує захищений шлях (`$3 > 5` — ціна такої обережності).
          const prog = awkProgram(sw);
          if (prog !== null && !/[>|]|system|getline|@/.test(prog)) continue;
          const low = sw.join(" ").toLowerCase();
          const hit = sw.slice(1).map((x) => hitFor(x, sedBases, sedCwdUnknown)).find(Boolean) ||
            [...PROTECTED_DIRS, ...PROTECTED_FILES]
              .filter((z) => low.includes(z.toLowerCase()))
              .map((z) => ({ rel: z, zone: z }))[0];
          if (hit) {
            deny(
              `програму awk не доведено як read-only, а виклик згадує \`${hit.rel}\``,
              `\`>\`, \`|\`, system(), getline чи -f дають awk писати у файл або виконувати команди; ` +
                `у захищеній зоні \`${hit.zone}\` такі програми блокуємо, а не вгадуємо`,
            );
          }
          continue;
        }
        if (sw[0] !== "sed") continue;
        const scripts = sedScripts(sw);
        const results = scripts === null ? [{ targets: [], unknown: true }] : scripts.map(sedAnalyze);
        if (!results.some((r) => r.unknown || r.targets.length)) continue;
        // Сценарій пише чи виконує, а виклик згадує hooksPath: `sed -n
        // 'w /home/dev/.gitconfig' /tmp/hooksPath-config` переписує глобальний конфіг
        // git, хоча ціль поза захищеними зонами. changesHooksConfig бачить лише
        // сегмент без лапок і для sed — тільки -i, тож це рішення — тут, для
        // цього виклику, як і для решти сценаріїв.
        if (/hookspath/i.test(sw.join(" "))) {
          deny(`сценарій sed пише чи виконує, а виклик згадує hooksPath (\`${sw.join(" ").slice(0, 120)}\`)`, HOOKSPATH_WHY);
        }
        for (const t of results.flatMap((r) => r.targets)) {
          const hit = hitFor(t, sedBases, sedCwdUnknown);
          if (hit) {
            deny(
              `сценарій sed пише у \`${hit.rel}\``,
              `команди w, W і s///w створюють і обнуляють файл навіть без -i, а \`${hit.zone}\` — захищена зона`,
            );
          }
        }
        if (results.some((r) => r.unknown)) {
          const pieces = [...sw.slice(1), ...(scripts ?? []).flatMap((x) => x.split(/[\s;{}!]+/))];
          const low = sw.join(" ").toLowerCase();
          const hit = pieces.map((x) => x && hitFor(x, sedBases, sedCwdUnknown)).find(Boolean) ||
            [...PROTECTED_DIRS, ...PROTECTED_FILES]
              .filter((z) => low.includes(z.toLowerCase()))
              .map((z) => ({ rel: z, zone: z }))[0];
          if (hit) {
            deny(
              `сценарій sed не доведено як read-only, а він згадує \`${hit.rel}\``,
              `e, r, a/i/c, -f чи нерозібраний вираз можуть писати або виконувати команди; ` +
                `у захищеній зоні \`${hit.zone}\` такі сценарії блокуємо, а не вгадуємо`,
            );
          }
        }
      }
    }

    for (const part of probe.split(/[;|&]+/)) {
      const raw = part.trim().split(/\s+/).filter(Boolean);
      const { tokens, uncertain } = stripWrappers(raw);

      // Ціль перенаправлення: `> файл` і `>> файл`. Перевіряємо саме ціль, а не
      // наявність ">" будь-де, інакше `ls app/scripts > /tmp/x` хибно блокувалось
      // би — там у захищену зону нічого не пишеться.
      for (const m of part.matchAll(/\d?>>?\s*([^\s;|&()<>]+)/g)) {
        const hit = hitFor(m[1], bases, cwdUnknown);
        if (hit) {
          deny(`перенаправлення виводу у \`${hit.rel}\``, `цей шлях лежить у захищеній зоні \`${hit.zone}\``);
        }
      }

      // Розбір непевний — не вгадуємо: якщо в команді згадано захищений шлях,
      // блокуємо.
      if (uncertain) {
        for (const token of raw) {
          const hit = hitFor(token, bases, cwdUnknown);
          if (hit) {
            deny(
              `обгортку з невідомим прапорцем не можна розібрати, а в команді згадано \`${hit.rel}\``,
              `не знаємо, де закінчується обгортка й починається команда, тож у захищеній зоні \`${hit.zone}\` блокуємо`,
            );
          }
        }
      }
      if (tokens.length === 0) continue;

      // Згадка `core.hooksPath` у `grep`/`echo`/повідомленні коміту нічого не
      // змінює; зміна ключа будь-яким шляхом — запис (див. changesHooksConfig).
      if (changesHooksConfig(part, raw, tokens)) {
        deny(`команда змінює git-налаштування хуків (\`${part.trim().slice(0, 120)}\`)`, HOOKSPATH_WHY);
      }

      // Пише в УСІ свої аргументи.
      // mv тут, а не серед «лише призначення»: перенесення з core ВИДАЛЯЄ
      // джерело, тобто змінює захищену зону так само, як запис у неї.
      const writesAllArgs = /^(?:tee|rm|mv|truncate|dd|chmod|chown|patch)$/.test(tokens[0]) ||
        (tokens[0] === "sed" && sedInPlace(tokens)) ||
        (tokens[0] === "git" && tokens[1] === "apply");
      // Пише лише в ОСТАННІЙ аргумент — призначення.
      const writesLastArg = /^(?:cp|ln|install)$/.test(tokens[0]);

      // Плюс куди файл ляже насправді: `cp x app/` пише в `app/x` (landingPaths).
      const moves = tokens[0] === "mv" ? landingPaths(tokens)
        : tokens[0] === "git" && tokens[1] === "mv" ? landingPaths(tokens.slice(1)) : [];
      const targets = writesAllArgs
        ? [...tokens.slice(1), ...moves]
        : writesLastArg
          ? landingPaths(tokens) // `cp -t app/src/core x` — ціль не остання
          : moves;

      for (const token of targets) {
        const hit = hitFor(token, bases, cwdUnknown);
        if (hit) {
          deny(
            `команда змінює \`${hit.rel}\``,
            `цей шлях лежить у захищеній зоні \`${hit.zone}\` (команда: ${cmd.slice(0, 120)})`,
          );
        }
      }

      // Видалення, перенесення чи зміна прав ТЕКИ, що містить захищену зону:
      // `rm -rf app`, `mv app /tmp`, `rm -rf *`, `find . -delete`. І
      // рекурсивне копіювання В таку теку: `cp -r /tmp/src app/` перезапише
      // app/src/core/*, хоча сама ціль `app/` у зоні не лежить.
      const recursiveCopy = writesLastArg &&
        tokens.some((t) => /^--(?:recursive|archive)$/.test(t) || /^-[^-]*[rRa]/.test(t));
      for (const token of [...removalSources(tokens), ...(recursiveCopy ? [splitTarget(tokens).target] : [])]) {
        const hit = coversProtected(token, bases, cwdUnknown);
        if (hit) {
          deny(
            `команда \`${tokens[0]}\` зачіпає \`${hit.rel}\`, а там лежить захищена зона`,
            `\`${hit.zone}\` видаляється чи переноситься разом із текою-предком (команда: ${cmd.slice(0, 120)})`,
          );
        }
      }

      // Backstop. Якщо в команді згадано захищений шлях, а верб не доведено
      // read-only — блокуємо. `sed -i`, `node -e`, `npm install` пишуть, тому
      // для них дозволу немає навіть попри те, що базовий верб у списку.
      const verb = tokens[0];
      const mutatingForm =
        writesViaOptions(tokens) ||
        (verb === "node" && tokens.includes("-e")) ||
        (verb === "npm" && tokens.includes("install")) ||
        (verb === "git" && !READ_ONLY_GIT.has((tokens[1] ?? "").replace(/^-+/, "") || "help")) ||
        // Read-only підкоманда git із файлом виводу: `git diff --output=F`,
        // `git log --output F`; `git grep -O<cmd>` запускає команду.
        (verb === "git" && tokens.some((t) => /^--output(?:=|$)/.test(t) || /^-O/.test(t) || t.startsWith("--open-files-in-pager")));
      const provablyReadOnly = READ_ONLY_BASH.has(verb) && !mutatingForm;
      if (!provablyReadOnly && !writesLastArg) {
        for (const token of tokens.slice(1)) {
          const hit = hitFor(token, bases, cwdUnknown);
          if (hit) {
            deny(
              `команду \`${verb}\` не доведено як read-only, а вона згадує \`${hit.rel}\``,
              `у захищеній зоні \`${hit.zone}\` дозволені лише команди з доведеним читанням; ` +
                `перелічувати інструменти запису по одному не можна — завжди знайдеться наступний`,
            );
          }
        }
      }

      // Шлях може сидіти всередині виразу, а не бути окремим токеном: у лапках,
      // у дужках, у тілі heredoc —
      //   python3 - <<PY … io.open(".claude/settings.json","w") … PY
      // Токенізація такого не бачить: `io.open(.claude/settings.json,w)` як
      // шлях нікуди не резолвиться. Тому для сегментів, не доведених як
      // read-only, шукаємо захищений префікс ще й підрядком у сирому тексті.
      // Для доведеного читання (`cat`, `grep`, `git diff`, `echo`) скану немає
      // — інакше блокувалося б і згадування шляху в повідомленні коміту.
      // cp/ln/install теж без скану: їхню ціль (з `-t` чи останню) вище
      // перевірено точно (разом з ім'ям джерела в теці-цілі), а решта
      // аргументів — джерела, тобто читання.
      // Інакше `cp app/src/core/log.ts /tmp/copy.ts` блокувався б даремно.
      if (!provablyReadOnly && !writesLastArg) {
        const low = part.toLowerCase();
        for (const zone of [...PROTECTED_DIRS, ...PROTECTED_FILES]) {
          if (low.includes(zone.toLowerCase())) {
            deny(
              `команда \`${verb}\` згадує \`${zone}\` всередині виразу`,
              `у захищеній зоні \`${zone}\` дозволені лише команди з доведеним читанням; ` +
                `шлях у лапках, у дужках чи в тілі heredoc — це той самий запис`,
            );
          }
        }
      }

      // Сегмент був `cd` — далі відносні шляхи рахуються і від нової теки
      // (а від старої теж: `cd` міг не вдатися).
      // Без цього `cd app/src/core && rm log.ts` проходив: `log.ts` від кореня
      // репозиторію не захищений, а що воно означає після `cd`, хук не бачив.
      if (CD_VERBS.has(verb)) {
        const st = { bases, cwdUnknown, cdpath };
        applyCd(st, tokens); // див. applyCd: `cd` може не вдатися
        bases = st.bases;
        cwdUnknown = st.cwdUnknown;
      }
    }

    process.exit(0);
  }

  const candidates = [];
  for (const f of PATH_FIELDS) {
    const v = input[f];
    if (typeof v === "string" && v.trim() !== "") candidates.push(v);
  }
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) {
      if (e && typeof e.file_path === "string" && e.file_path.trim() !== "") {
        candidates.push(e.file_path);
      }
    }
  }

  // Поля зі шляхом немає — це не той запис, який ми вміємо перевірити. Пропускаємо:
  // блокувати тут означало б ламати сторонні інструменти, нічого не захистивши.
  if (candidates.length === 0) process.exit(0);

  for (const c of candidates) {
    const hit = classify(c, cwd);
    if (hit) {
      deny(`запис у \`${hit.rel}\` (${toolName})`, `цей шлях лежить у захищеній зоні \`${hit.zone}\``);
    }
  }

  process.exit(0);
} catch (err) {
  // Помилка в самому хуку не повинна перетворитись на тихий дозвіл.
  deny("внутрішня помилка хука", String(err && err.message ? err.message : err));
}
