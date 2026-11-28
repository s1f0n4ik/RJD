#!/usr/bin/env bash
# Самообновление службы обновления с возвратом прежней версии: upgrade.sh <deb> <каталог состояния> <текущая версия> <новая версия>

set -u

DEB="$1"
STATE="$2"
FROM="$3"
TO="$4"
RESULT="$STATE/upgrade.json"
BACKUP="$STATE/updater-backup.tar"
# Пакет работающей версии: им прежняя версия ставится обратно штатно
CURRENT="$STATE/updater-current.deb"
WAIT="${UPGRADE_WAIT:-90}"

log() {
	echo "$(date +%H:%M:%S) $*" >> "$STATE/board.log"
	echo "$*"
}

result() {
	# result <состояние> <текст ошибки>
	python3 - "$RESULT" "$1" "$FROM" "$TO" "$2" <<'EOF'
import json, os, sys, time
path, state, old, new, error = sys.argv[1:]
with open(path + ".tmp", "w", encoding="utf-8") as f:
    json.dump({"state": state, "from": old, "to": new, "error": error or None, "at": time.time()}, f, ensure_ascii=False)
os.replace(path + ".tmp", path)
EOF
}

answers() {
	# answers <версия>: update-minion отвечает этой версией, включённый update-master отвечает
	local deadline=$(( SECONDS + WAIT ))
	until curl -fsS --max-time 3 http://127.0.0.1:8004/status 2>/dev/null \
		| python3 -c 'import json, sys; sys.exit(json.load(sys.stdin).get("updater") != sys.argv[1])' "$1" 2>/dev/null; do
		(( SECONDS < deadline )) || return 1
		sleep 3
	done
	if systemctl is-enabled --quiet update-master.service; then
		until curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:8005/lock; do
			(( SECONDS < deadline )) || return 1
			sleep 3
		done
	fi
}

result running ""
UNITS=()
for unit in update-minion.service update-master.service; do
	[[ -f "/lib/systemd/system/$unit" ]] && UNITS+=("lib/systemd/system/$unit")
done
if ! tar -C / -cf "$BACKUP" opt/varan-updater "${UNITS[@]}"; then
	log "самообновление службы: не удалось сохранить копию $FROM, обновление пропущено"
	result failed "не удалось сохранить копию службы обновления $FROM, обновление пропущено"
	exit 1
fi

if dpkg -i "$DEB"; then
	if answers "$TO"; then
		rm -f "$BACKUP"
		mv -f "$DEB" "$CURRENT"
		log "служба обновления $TO работает"
		result ok ""
		exit 0
	fi
	ERROR="служба обновления $TO не ответила за $WAIT с"
else
	ERROR="dpkg -i службы обновления $TO завершился с кодом $?"
fi

log "$ERROR, возврат на $FROM"
if [[ -f "$CURRENT" && "$(dpkg-deb -f "$CURRENT" Version 2>/dev/null)" == "$FROM" ]] && dpkg -i "$CURRENT"; then
	log "пакет службы обновления $FROM поставлен заново"
else
	# Пакета прежней версии нет: возвращаются файлы, база dpkg числит пакет $TO до следующей установки
	rm -rf /opt/varan-updater
	tar -C / -xf "$BACKUP"
	systemctl daemon-reload
	systemctl restart update-minion.service
	if systemctl is-enabled --quiet update-master.service; then
		systemctl restart update-master.service
	fi
fi
if answers "$FROM"; then
	log "служба обновления возвращена на $FROM"
	result failed "$ERROR, служба возвращена на $FROM"
else
	log "служба обновления $FROM после возврата не отвечает"
	result failed "$ERROR, возврат на $FROM не помог: служба не отвечает"
fi
exit 1
