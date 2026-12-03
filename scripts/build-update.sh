#!/usr/bin/env bash
# Сборка файла обновления varan: образы обеих ролей, ядро и служба обновления в одном .tar.
# Запускается на arm64-плате с интернетом, где склонирован репозиторий.
#
#   scripts/build-update.sh                          дельта от постоянной базы ($VARAN_RELEASES_DIR/BASE)
#   scripts/build-update.sh --full                   полный файл: первая установка и платы старше базы
#   scripts/build-update.sh --also-from-last         ещё дельта от последнего собранного выпуска (маленькая)
#   scripts/build-update.sh --set-base=<тег>         сделать собранный выпуск постоянной базой
#   scripts/build-update.sh --full-auth --out-dir=/home/orangepi/updates
#
# Номер выпуска — файл VERSION в корне (1.2.3): перед сборкой поднимите его и закоммитьте, повтор номера не соберётся.
# Результат: varan-update-<тег>-full.tar или varan-update-<тег>-from-<база>.tar, и по файлу на каждую --also-from;
# все файлы — один выпуск, сервер парка отдаёт машине подходящий к её версии. Манифест выпуска остаётся в
# $VARAN_RELEASES_DIR/<тег>/.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

BASE=""
# Дополнительные файлы того же выпуска: дельты от этих выпусков (образы собираются один раз)
ALSO=()
ALSO_LAST="false"
FULL="false"
SET_BASE=""
FULL_AUTH="false"
OUT_DIR="$PWD"
ALLOW_DIRTY="false"
RELEASES_DIR="${VARAN_RELEASES_DIR:-$HOME/varan-releases}"
# Постоянная база: все дельты собираются от неё и встают на платы с ней или с более новым выпуском
BASE_FILE="$RELEASES_DIR/BASE"
BUILD_ROOT="${VARAN_BUILD_DIR:-$HOME/varan-build}"
# Ядро собирается в четыре потока: на восьми плата перезагружалась вместе с работающим media-center
MC_JOBS="${MC_BUILD_JOBS:-4}"
DELTA_WARN=$(( 200 * 1024 * 1024 ))

usage() {
	cat <<'EOF'
Использование: build-update.sh [--full | --base=TAG] [--also-from=TAG ... | --also-from-last] [--full-auth] [--out-dir=DIR] [--allow-dirty]
               build-update.sh --set-base=TAG

  без флагов      дельта от постоянной базы из $VARAN_RELEASES_DIR/BASE
  --full          полный файл со всеми слоями
  --base=TAG      дельта от другого выпуска TAG (его манифест в $VARAN_RELEASES_DIR/TAG/)
  --also-from=TAG ещё один файл того же выпуска: дельта от TAG; можно повторять
  --also-from-last  то же от последнего собранного выпуска в $VARAN_RELEASES_DIR
  --set-base=TAG  сделать выпуск TAG постоянной базой: его образы копируются в varan-base/*
  --full-auth     фронт собирается с авторизацией на всех маршрутах
  --out-dir=DIR   куда положить файл (по умолчанию текущий каталог)
  --allow-dirty   собрать из незакоммиченного дерева, тег помечается -dirty
EOF
}

die() {
	echo "ОШИБКА: $*" >&2
	exit 1
}

warn() {
	echo "ВНИМАНИЕ: $*" >&2
}

for arg in "$@"; do
	case "$arg" in
		--base=*) BASE="${arg#*=}" ;;
		--also-from=*) ALSO+=("${arg#*=}") ;;
		--also-from-last) ALSO_LAST="true" ;;
		--full) FULL="true" ;;
		--set-base=*) SET_BASE="${arg#*=}" ;;
		--full-auth) FULL_AUTH="true" ;;
		--out-dir=*) OUT_DIR="${arg#*=}" ;;
		--allow-dirty) ALLOW_DIRTY="true" ;;
		-h|--help) usage; exit 0 ;;
		*) usage >&2; die "неизвестный аргумент: $arg" ;;
	esac
done

# ========== Проверки окружения ==========

ARCH="$(uname -m)"
[[ "$ARCH" == "aarch64" ]] || die "образы и ядро собираются только на aarch64, здесь $ARCH"

for tool in git docker cmake dpkg-deb python3; do
	command -v "$tool" >/dev/null || die "не найден $tool"
done
docker compose version >/dev/null 2>&1 || die "не найден плагин docker compose"
docker info >/dev/null 2>&1 || die "демон docker недоступен"
[[ -f /opt/gstreamer-1.28/env.sh ]] || die "нет /opt/gstreamer-1.28/env.sh: ядро не соберётся"

cd "$REPO_ROOT"

# ========== Постоянная база ==========

# Образы базы живут под varan-base/*: чистка при обновлениях трогает только varan/<сервис>
if [[ -n "$SET_BASE" ]]; then
	[[ -f "$RELEASES_DIR/$SET_BASE/manifest.json" ]] || die "нет манифеста $RELEASES_DIR/$SET_BASE/manifest.json: базой может быть только выпуск, собранный этим скриптом"
	SERVICES=()
	for compose_file in docker-compose.minion.yml docker-compose.master.yml; do
		mapfile -t -O "${#SERVICES[@]}" SERVICES < <(docker compose -f "$compose_file" config --services)
	done
	for svc in "${SERVICES[@]}"; do
		docker image inspect "varan/$svc:$SET_BASE" >/dev/null 2>&1 || die "нет образа varan/$svc:$SET_BASE на этой плате"
	done
	docker image ls --format '{{.Repository}}:{{.Tag}}' --filter 'reference=varan-base/*' | while read -r old; do
		docker image rm "$old" >/dev/null
	done
	for svc in "${SERVICES[@]}"; do
		docker tag "varan/$svc:$SET_BASE" "varan-base/$svc:$SET_BASE"
	done
	echo "$SET_BASE" > "$BASE_FILE"
	echo "==> Постоянная база: $SET_BASE (образы varan-base/*:$SET_BASE, $BASE_FILE)"
	exit 0
fi

[[ "$FULL" == "true" && -n "$BASE" ]] && die "--full и --base исключают друг друга"
if [[ "$FULL" != "true" && -z "$BASE" ]]; then
	[[ -f "$BASE_FILE" ]] || die "постоянная база не задана ($BASE_FILE): соберите полный файл с --full и выставьте базу через --set-base=<тег>"
	BASE="$(cat "$BASE_FILE")"
fi

# Последний собранный выпуск: каталоги выпусков с манифестом, по тегу (дата и время в начале тега). Он же — предыдущий
# в цепочке выпусков (prev в манифесте): сервер парка не примет этот выпуск, пока не загружен предыдущий
LAST="$({ find "$RELEASES_DIR" -mindepth 2 -maxdepth 2 -name manifest.json -printf '%h\n' 2>/dev/null || true; } | xargs -r -n1 basename | sort | tail -n 1)"
if [[ "$ALSO_LAST" == "true" ]]; then
	[[ -n "$LAST" ]] || die "--also-from-last: в $RELEASES_DIR нет собранных выпусков"
	ALSO+=("$LAST")
fi
EXTRA=()
for extra in "${ALSO[@]}"; do
	[[ -f "$RELEASES_DIR/$extra/manifest.json" ]] || die "нет манифеста $RELEASES_DIR/$extra/manifest.json: дельта собирается только от выпуска, собранного этим скриптом"
	if [[ "$extra" == "$BASE" || " ${EXTRA[*]} " == *" $extra "* ]]; then
		warn "дельта от $extra уже в списке, повтор пропущен"
		continue
	fi
	EXTRA+=("$extra")
done

# ========== Тег выпуска ==========

SHA="$(git rev-parse --short=7 HEAD)"
STAMP="$(date +%Y-%m-%d-%H%M)"
TAG="$STAMP-$SHA"
DEB_SUFFIX="${STAMP//-/}.$SHA"

# Выпуск определяется коммитом: из грязного дерева он не воспроизводится
if ! git diff --quiet HEAD -- || [[ -n "$(git ls-files --others --exclude-standard)" ]]; then
	[[ "$ALLOW_DIRTY" == "true" ]] || die "в рабочем дереве есть незакоммиченные изменения; закоммитьте их или запустите с --allow-dirty"
	TAG="$TAG-dirty"
	DEB_SUFFIX="$DEB_SUFFIX.dirty"
	warn "сборка из незакоммиченного дерева, тег помечен -dirty"
fi

# Номер выпуска — файл VERSION в корне репозитория (1.2.3), его меняют перед сборкой. Номер чистой сборки не повторяется
# и растёт; у сборки из незакоммиченного дерева — с -dirty, без проверки
[[ -f "$REPO_ROOT/VERSION" ]] || die "нет файла VERSION в корне репозитория"
NUMBER="$(tr -d '[:space:]' < "$REPO_ROOT/VERSION")"
[[ "$NUMBER" =~ ^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$ ]] || die "VERSION: нужен номер вида 1.2.3, а там '$NUMBER'"
if [[ "$TAG" == *-dirty ]]; then
	NUMBER="$NUMBER-dirty"
else
	# Манифесты до нумерации номера не содержат: grep без совпадений не должен обрывать сборку (pipefail)
	BUILT="$({ find "$RELEASES_DIR" -mindepth 2 -maxdepth 2 -name manifest.json -print0 2>/dev/null \
		| xargs -0 -r grep -ho '"version": "[0-9.]*"' || true; } | sed 's/.*: "\(.*\)"/\1/' | sort -V | tail -n 1)"
	if [[ -n "$BUILT" ]]; then
		[[ "$NUMBER" != "$BUILT" && "$(printf '%s\n%s\n' "$BUILT" "$NUMBER" | sort -V | tail -n 1)" == "$NUMBER" ]] \
			|| die "номер $NUMBER из VERSION не выше уже собранного $BUILT: поднимите номер в VERSION и закоммитьте"
	fi
fi

BASE_MANIFEST=""
if [[ -n "$BASE" ]]; then
	BASE_MANIFEST="$RELEASES_DIR/$BASE/manifest.json"
	[[ -f "$BASE_MANIFEST" ]] || die "нет манифеста базы $BASE_MANIFEST: дельта собирается только от выпуска, собранного этим скриптом"
fi
[[ ! -e "$RELEASES_DIR/$TAG" ]] || die "выпуск $TAG уже собран: $RELEASES_DIR/$TAG"

SUFFIX=""
[[ "$FULL_AUTH" == "true" ]] && SUFFIX="-auth"
if [[ -n "$BASE" ]]; then
	NAME="varan-update-$TAG-from-$BASE$SUFFIX.tar"
else
	NAME="varan-update-$TAG-full$SUFFIX.tar"
fi

export TAG FULL_AUTH

echo "==> Выпуск $NUMBER ($TAG), база: ${BASE:-нет (полный файл)}, предыдущий: ${LAST:-нет}, FULL_AUTH=$FULL_AUTH"

# Рабочий каталог на диске: в /tmp (tmpfs) полные образы не помещаются
WORK="$BUILD_ROOT/work-$TAG"
mkdir -p "$WORK"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/stage"

# ========== Образы ролей ==========

for ROLE in minion master; do
	COMPOSE_FILE="$REPO_ROOT/docker-compose.$ROLE.yml"
	[[ -f "$COMPOSE_FILE" ]] || die "не найден $COMPOSE_FILE"
	FILES=(-f "$COMPOSE_FILE")

	# Кэш из образов баз: неизменные шаги дают те же слои, даже если кэш сборки чистили. Каждая база — свой источник:
	# слои, совпавшие с выпуском, на котором стоит машина, не попадают в её дельту
	SOURCES=()
	[[ -n "$BASE" ]] && SOURCES+=("$BASE")
	SOURCES+=("${EXTRA[@]}")
	if (( ${#SOURCES[@]} )); then
		OVERRIDE="$WORK/cache-from-$ROLE.yml"
		echo "services:" > "$OVERRIDE"
		for svc in $(docker compose -f "$COMPOSE_FILE" config --services); do
			found=()
			for source in "${SOURCES[@]}"; do
				image=""
				for candidate in "varan-base/$svc:$source" "varan/$svc:$source"; do
					if docker image inspect "$candidate" >/dev/null 2>&1; then
						image="$candidate"
						break
					fi
				done
				if [[ -n "$image" ]]; then
					found+=("$image")
				else
					warn "нет образа varan/$svc:$source — его слои в дельте от $source могут собраться заново и увеличить файл"
				fi
			done
			if (( ${#found[@]} )); then
				printf '  %s:\n    build:\n      cache_from:\n' "$svc" >> "$OVERRIDE"
				printf '        - %s\n' "${found[@]}" >> "$OVERRIDE"
			fi
		done
		FILES+=(-f "$OVERRIDE")
	fi

	echo "==> Сборка образов роли $ROLE"
	docker compose "${FILES[@]}" build --build-arg BUILDKIT_INLINE_CACHE=1

	mapfile -t IMAGES < <(docker compose -f "$COMPOSE_FILE" config --images)
	[[ ${#IMAGES[@]} -gt 0 ]] || die "в $COMPOSE_FILE не найдено ни одного сервиса"
	for img in "${IMAGES[@]}"; do
		[[ "$img" == varan/* ]] || die "образ '$img': в $COMPOSE_FILE у каждого сервиса должен быть image: varan/<сервис>:\${TAG:-latest}"
		[[ "$img" == *":$TAG" ]] || die "образ '$img' собран не с тегом $TAG"
	done

	mkdir -p "$STAGE/$ROLE"
	echo "==> docker save роли $ROLE"
	docker save "${IMAGES[@]}" -o "$STAGE/$ROLE/images.tar"

	# На устройстве файл лежит под именем по умолчанию, чтобы docker compose находил его без -f
	cp "$COMPOSE_FILE" "$STAGE/$ROLE/docker-compose.yml"

	# Мастеру нужен корень varan, миньону — только тег: storage-service смотрит в фиксированный /storage
	if [[ "$ROLE" == "master" ]]; then
		[[ -f "$REPO_ROOT/.env.example" ]] || die "не найден $REPO_ROOT/.env.example"
		grep -v -E '^(TAG|FULL_AUTH)=' "$REPO_ROOT/.env.example" > "$STAGE/$ROLE/.env.example"
	else
		: > "$STAGE/$ROLE/.env.example"
	fi
	# Номер выпуска (VERSION) едет рядом с тегом: по нему машина показывает свою версию
	printf '\n# Зафиксировано при сборке, править вручную не нужно.\nTAG=%s\nNUMBER=%s\n' "$TAG" "$NUMBER" >> "$STAGE/$ROLE/.env.example"
	if [[ "$ROLE" == "master" ]]; then
		echo "FULL_AUTH=$FULL_AUTH" >> "$STAGE/$ROLE/.env.example"
	fi

	for script in install.sh rollback.sh; do
		install -m 755 "$REPO_ROOT/scripts/package/$script" "$STAGE/$ROLE/$script"
	done
done

# ========== Ядро ==========

MC_BUILD_DIR="$BUILD_ROOT/media-center"
MC_VERSION="$(sed -n 's/^project(media-center VERSION \([0-9.]*\).*/\1/p' "$REPO_ROOT/media-center/CMakeLists.txt")"
[[ -n "$MC_VERSION" ]] || die "не нашёл версию в media-center/CMakeLists.txt"
MC_VERSION="$MC_VERSION+$DEB_SUFFIX"

echo "==> Сборка ядра Release в $MC_BUILD_DIR (-j$MC_JOBS)"
(
	set +u
	source /opt/gstreamer-1.28/env.sh
	cmake -S "$REPO_ROOT/media-center" -B "$MC_BUILD_DIR" -DCMAKE_BUILD_TYPE=Release
	nice cmake --build "$MC_BUILD_DIR" -j"$MC_JOBS"
)

mkdir -p "$WORK/debs"
MC_DEB="$(bash "$REPO_ROOT/media-center/build-deb.sh" "$MC_BUILD_DIR" "$MC_VERSION" "$WORK/debs")"
mv "$MC_DEB" "$STAGE/media-center.deb"

UPDATER_VERSION="1.0.0+$DEB_SUFFIX"
UPDATER_DEB="$(bash "$REPO_ROOT/updater/build-deb.sh" "$UPDATER_VERSION" "$WORK/debs")"
mv "$UPDATER_DEB" "$STAGE/updater.deb"

# ========== Файл обновления ==========

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
ARCHIVE="$OUT_DIR/$NAME"

pack() {
	python3 "$REPO_ROOT/scripts/update-pack.py" --stage "$STAGE" --tag "$TAG" --base-manifest "$1" \
		--mc-dir "$MC_BUILD_DIR" --updater-dir "$REPO_ROOT/updater" --updater-version "$UPDATER_VERSION" --out "$2" ${3:+--keep-images} \
		--prev "$LAST" --version "$NUMBER"
}

echo "==> Упаковка"
pack "$BASE_MANIFEST" "$ARCHIVE" "${EXTRA[*]}"

# Манифест выпуска — основного файла: от него собираются следующие дельты (нужны только слои образов)
mkdir -p "$RELEASES_DIR/$TAG"
cp "$STAGE/manifest.json" "$RELEASES_DIR/$TAG/manifest.json"

SIZE="$(stat -c %s "$ARCHIVE")"
if [[ -n "$BASE" ]] && (( SIZE > DELTA_WARN )); then
	warn "дельта больше 200 МБ: изменились зависимости или базовый образ"
fi
ARCHIVES=("$ARCHIVE")

# Ещё файлы того же выпуска: тот же stage, другой манифест базы
for i in "${!EXTRA[@]}"; do
	extra="${EXTRA[$i]}"
	EXTRA_ARCHIVE="$OUT_DIR/varan-update-$TAG-from-$extra$SUFFIX.tar"
	echo "==> Упаковка дельты от $extra"
	rest="${EXTRA[*]:$((i + 1))}"
	pack "$RELEASES_DIR/$extra/manifest.json" "$EXTRA_ARCHIVE" "$rest"
	ARCHIVES+=("$EXTRA_ARCHIVE")
done

echo "==> Готово:"
for archive in "${ARCHIVES[@]}"; do
	echo "    $archive ($(du -h "$archive" | cut -f1))"
done
echo "    манифест выпуска: $RELEASES_DIR/$TAG/manifest.json"
echo "    образы varan/*:$TAG остаются здесь: от них собираются следующие дельты"
