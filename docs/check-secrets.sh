#!/usr/bin/env bash
# Пошук секретів в інтеграціях — одне джерело для AC `/generate-integration`,
# docs/verification.md і передпушевої перевірки. Раніше ця перевірка жила в
# трьох копіях однорядкових grep-ів, і кожна з них ламалась по-своєму
# (історія — у docs/check-commands.md, розділ «Пошук секретів»).
#
#   bash docs/check-secrets.sh                  # усі модулі app/src/integrations/
#   bash docs/check-secrets.sh telegram-notify  # один модуль і його тест
#   bash docs/check-secrets.sh --self-test      # чи сама перевірка вміє впасти
#
# exit 0 — чисто; 1 — є збіг без пояснення; 2 — перевірку не виконано
# (немає файлу, немає perl/grep, помилка читання). Кожне знайдене в тестах
# значення друкується завжди: його треба побачити, а не повірити фільтру.
#
# Що саме шукається — шаблон SECRET нижче, і лише він: Slack-токени
# (xoxa/xoxb/xoxp), Slack webhook URL на hooks.slack.com, ключі `sk-…`,
# GitHub `ghp_…`, Telegram `<id>:<секрет>`, `Bearer …`. exit 0 означає «цих
# форм немає», а не «секретів немає взагалі»: пароль чи ключ іншого формату
# скрипт не побачить.
set -u
cd "$(dirname "$0")/.." || exit 2

# Slack, OpenAI-подібні, GitHub, Telegram, Bearer. Telegram-токен — це
# `<id>:<секрет>`; префікс `bot` додає лише URL, тож шаблон його не вимагає.
SECRET='(xox[abp]-[A-Za-z0-9-]{6,}|hooks\.slack\.com/services/[A-Za-z0-9/_-]{10,}|sk-[A-Za-z0-9-]{10,}|ghp_[A-Za-z0-9]{10,}|[0-9]{6,12}:[A-Za-z0-9_-]{20,}|Bearer [A-Za-z0-9._~+/=-]{10,})'

# Слова, що роблять ЗНАЧЕННЯ самоочевидно фальшивим. Не `0000` (справжній
# токен може містити нулі) і не `test`/`stub` (вони є в кожному рядку тесту).
FAKE='fake|example|dummy|placeholder'

# --self-test: кожен випадок, на якому мовчала одна з попередніх версій цієї
# перевірки, — у тимчасовій копії. Робоче дерево не чіпається. Токени
# складаються з частин, щоб цілими в цьому файлі їх не було.
if [ "${1:-}" = "--self-test" ]; then
  TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
  mkdir -p "$TMP/docs" "$TMP/app/src/integrations"
  cp "$0" "$TMP/docs/check-secrets.sh"
  cp app/src/integrations/*.ts "$TMP/app/src/integrations/"
  M="$TMP/app/src/integrations/telegram-notify.ts"; T="${M%.ts}.test.ts"
  cp "$M" "$TMP/m"; cp "$T" "$TMP/t"
  TG="7123456789:AAQ$(printf 'wErTyUiOpAsDf%s' GhJkLzXcVbNm1234567)"
  SL="xo$(printf xb)-9988776655-QwErTyUiOp$(printf AsDfGhJk)"
  NL="xo$(printf xb)-1000020000-QwErTyUiOp$(printf AsDfGhJk)"
  FK="bot1234567890:AAFakeTokenForTestsOnly000000"
  bad=0
  # case_ ОПИС ОЧІКУВАНИЙ_EXIT [аргументи скрипта…]
  case_() {
    local desc="$1" want="$2"; shift 2
    bash "$TMP/docs/check-secrets.sh" "$@" >/dev/null 2>&1; got=$?
    if [ "$got" = "$want" ]; then echo "  ok   exit=$got  $desc"; else echo "  FAIL exit=$got, треба $want  $desc"; bad=1; fi
    cp "$TMP/m" "$M"; cp "$TMP/t" "$T"
  }
  case_ "чисте дерево" 0
  printf '\nconst t = "%s";\n' "$TG" >> "$M";                                    case_ "Telegram-токен без bot у модулі" 1
  printf '\nconst leaked = "%s";\n' "$SL" >> "$T";                               case_ "справжній на вигляд токен у змінній тесту" 1
  printf '\nvi.stubEnv("SLACK_TOKEN", "%s");\n' "$NL" >> "$T";                   case_ "токен із 0000 у vi.stubEnv" 1
  printf '\nvi.stubEnv(\n  "TELEGRAM_BOT_TOKEN",\n  "%s",\n);\n' "$FK" >> "$T"; case_ "фальшивий у багаторядковому vi.stubEnv" 0
  printf '\nconst t = "%s"; // vi.stubEnv( не тут\n' "$FK" >> "$T";              case_ "вшитий фальшивий + коментар vi.stubEnv(" 1
  printf "\nvi.stubEnv('X', '%s');\n" "$FK" >> "$T";                             case_ "одинарні лапки у vi.stubEnv" 0
  printf '\n// vi.stubEnv("SLACK_TOKEN", "%s");\n' "$SL" >> "$T";                case_ "справжній на вигляд у коментарі" 1
  WH="https://hooks.$(printf slack).com/services/T0A1B2C3D/B4E5F6G7H/$(printf QwErTyUiOp)AsDfGhJk"
  printf '\nconst url = "%s";\n' "$WH" >> "$M";                                 case_ "Slack webhook URL у модулі" 1
  case_ "один модуль, ім'я правильне" 0 telegram-notify
  case_ "ім'я з друкарською помилкою" 2 telegram-notfy
  mv "$T" "$TMP/t.moved"
  bash "$TMP/docs/check-secrets.sh" telegram-notify >/dev/null 2>&1; got=$?
  mv "$TMP/t.moved" "$T"
  if [ "$got" = 2 ]; then echo "  ok   exit=2  модуль без тесту"; else echo "  FAIL exit=$got, треба 2  модуль без тесту"; bad=1; fi
  mkdir -p "$TMP/bin"; for b in dirname grep; do ln -sf "$(command -v $b)" "$TMP/bin/$b"; done
  PATH="$TMP/bin" "$BASH" "$TMP/docs/check-secrets.sh" >/dev/null 2>&1; got=$?
  if [ "$got" = 2 ]; then echo "  ok   exit=2  немає perl"; else echo "  FAIL exit=$got, треба 2  немає perl"; bad=1; fi
  exit $bad
fi

# Інструмент, який не запустився, не має перетворитись на «чисто».
for tool in grep perl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "ПОМИЛКА: немає $tool — перевірку не виконано"; exit 2; }
done

mods=(); tests=()
if [ $# -gt 0 ]; then
  # Ім'я з друкарською помилкою раніше давало exit 0, нічого не просканувавши.
  # Тепер і модуль, і його тест мусять існувати: тест обов'язковий для кожної
  # інтеграції (conventions.md, конвенція 10).
  m="app/src/integrations/$1.ts"; t="app/src/integrations/$1.test.ts"
  [ -f "$m" ] || { echo "ПОМИЛКА: немає модуля $m"; exit 2; }
  [ -f "$t" ] || { echo "ПОМИЛКА: немає тесту $t — значення в тесті не перевірено"; exit 2; }
  mods=("$m"); tests=("$t")
else
  for f in app/src/integrations/*.ts; do
    case "$f" in *.test.ts) tests+=("$f") ;; *) mods+=("$f") ;; esac
  done
  [ ${#mods[@]} -gt 0 ] || { echo "ПОМИЛКА: у app/src/integrations/ немає модулів"; exit 2; }
  # Модуль без тесту — не мовчки: реєстр index.ts законно без тесту, решта — ні.
  for m in "${mods[@]}"; do
    [ -f "${m%.ts}.test.ts" ] || echo "  --  ${m}: тесту немає, значень у тесті перевіряти нічого"
  done
fi
fail=0
err() { echo "ПОМИЛКА: $*"; exit 2; }

# 1. Продакшн-модуль: будь-який збіг — провал. grep: 0 — збіг, 1 — нема, 2 — помилка.
for f in "${mods[@]}"; do
  out=$(grep -nE "$SECRET" "$f"); rc=$?
  [ $rc -gt 1 ] && err "grep не прочитав $f"
  [ $rc -eq 0 ] && { echo "СЕКРЕТ У МОДУЛІ $f:"; echo "$out"; fail=1; }
done

for f in "${tests[@]}"; do
  # 2. Тест: кожне ЗНАЧЕННЯ (grep -o — лише сам токен, не рядок) фальшиве.
  vals=$(grep -oE "$SECRET" "$f"); rc=$?
  [ $rc -gt 1 ] && err "grep не прочитав $f"
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    if printf '%s' "$v" | grep -qiE "$FAKE"; then
      echo "  ok  $f: $v"
    else
      echo "НЕФАЛЬШИВЕ ЗНАЧЕННЯ $f: $v"; fail=1
    fi
  done <<< "$vals"

  # 3. І потрапляє в код лише через vi.stubEnv. Прибираємо коментарі та всі
  #    виклики vi.stubEnv("ІМ'Я", "значення") — з переносами рядків теж — і
  #    дивимось, чи лишився токен деінде. Так виклик на кількох рядках не дає
  #    хибної тривоги, а `// vi.stubEnv(` у кінці рядка з вшитим токеном не
  #    ховає цей токен.
  stripped=$(perl -0777 -pe '
      s{/\*.*?\*/}{}gs;
      s{^[ \t]*//[^\n]*}{}mg;
      s{vi\.stubEnv\(\s*(["\x27`])(?:(?!\1).)*\1\s*,\s*(["\x27`])(?:(?!\2).)*\2\s*,?\s*\)}{}gs;
    ' "$f") || err "perl не обробив $f"
  rest=$(printf '%s' "$stripped" | grep -oE "$SECRET"); rc=$?
  [ $rc -gt 1 ] && err "grep не обробив залишок $f"
  [ $rc -eq 0 ] && { echo "ПОЗА vi.stubEnv $f:"; echo "$rest"; fail=1; }
done

exit $fail
