#!/usr/bin/env bash
# Запечатывание платы после prepare-5max.sh: роли сняты (образы контейнеров и пакет установки ролей остаются),
# данные и следы этой машины удалены, пользователь orangepi переименован, вход root закрыт,
# поставлена служба первого запуска. После него — только capture.sh, без перезагрузки:
# первая же загрузка выдаст этой плате свои ключи и machine-id.
#
#   sudo systemd-run --unit=varan-seal bash seal.sh <новый пользователь> <файл с паролем | -> <каталог скриптов>
#
# Отдельной службой — потому что переименование завершает все процессы orangepi, в том числе SSH-сессию.
# Файл с паролем (одна строка) удаляется сразу после чтения.
# Повторно — на запечатанной плате, обновлённой до нового выпуска: пользователь уже переименован,
# «-» вместо файла оставляет его пароль.
set -euo pipefail

NEW_USER=${1:?новый пользователь}
PASS_FILE=${2:?файл с паролем или -}
HERE=$(cd "${3:?каталог со скриптами образа}" && pwd)
OLD_USER=orangepi
PKG=/var/tmp/varan-pkg
INSTALL=/opt/varan-install
exec > >(tee -a /var/log/varan-seal.log) 2>&1
echo "== $(date '+%F %T') запечатывание"

NEW_PASS=""
if [[ "$PASS_FILE" == "-" ]]; then
	! id "$OLD_USER" >/dev/null 2>&1 || { echo "$OLD_USER ещё не переименован: нужен файл с паролем" >&2; exit 1; }
	id "$NEW_USER" >/dev/null 2>&1 || { echo "нет пользователя $NEW_USER" >&2; exit 1; }
else
	NEW_PASS=$(head -n1 "$PASS_FILE")
	shred -u "$PASS_FILE" 2>/dev/null || rm -f "$PASS_FILE"
	[[ -n "$NEW_PASS" ]] || { echo "пустой пароль" >&2; exit 1; }
fi

# ── Роли: пакет установки остаётся, стек снимается ──
mapfile -t PACKAGES < <(ls -1d "$PKG"/varan-update-* 2>/dev/null | sort)
(( ${#PACKAGES[@]} )) || { echo "нет распакованных выпусков в $PKG" >&2; exit 1; }
LAST=${PACKAGES[-1]}
TAG=$(sed -n 's/^TAG=//p' "$LAST/master/.env.example")
BASE_TAG=$(sed -n 's/^TAG=//p' "${PACKAGES[0]}/master/.env.example")
echo "выпуск $TAG, база $BASE_TAG"

rm -rf "$INSTALL"
mkdir -p "$INSTALL"
for role in master minion; do
	cp -a "$LAST/$role" "$INSTALL/$role"
	rm -f "$INSTALL/$role"/images.tar*
done
# Пакеты ядра и службы обновления — из последнего выпуска, где они есть (в дельте их может не быть)
for deb in media-center.deb updater.deb; do
	for (( i=${#PACKAGES[@]}-1; i>=0; i-- )); do
		if [[ -f "${PACKAGES[$i]}/$deb" ]]; then cp "${PACKAGES[$i]}/$deb" "$INSTALL/$deb"; break; fi
	done
done
cp "$LAST/manifest.json" "$INSTALL/manifest.json"
cat > "$INSTALL/README" <<EOF
Пакет установки ролей выпуска $TAG. Образы контейнеров уже загружены, файл выпуска не нужен.
  исполнитель:  cd $INSTALL/minion && sudo ./install.sh
  мастер:       cd $INSTALL/master && sudo VARAN_UNATTENDED=1 ./install.sh   (корень /var/lib/varan)
Флаги ядра платы — /etc/default/media-center (--gateway-ip/--detection-ip = адрес мастера, --modules).
EOF

for role in master minion; do
	if [[ -f /opt/varan-$role/docker-compose.yml ]]; then
		docker compose -p "varan-$role" -f "/opt/varan-$role/docker-compose.yml" --env-file "/opt/varan-$role/.env" down -v --remove-orphans
	fi
done
systemctl disable --now media-center.service update-master.service 2>/dev/null || true
rm -rf /opt/varan-master /opt/varan-minion

# Образы базы — под varan-base/*: от них собираются дельты, чистка при обновлениях их не трогает
if [[ "$BASE_TAG" != "$TAG" ]]; then
	docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -F ":$BASE_TAG" | grep '^varan/' | while read -r img; do
		svc=${img#varan/}; svc=${svc%%:*}
		docker tag "$img" "varan-base/$svc:$BASE_TAG"
		docker rmi "$img" >/dev/null
	done
fi
docker container prune -f
docker volume prune -af
docker network prune -f
docker builder prune -af >/dev/null 2>&1 || true
rm -f /var/lib/docker/engine-id
docker image ls --format '{{.Repository}}:{{.Tag}} {{.Size}}'

# ── Данные машины ──
find /var/lib/varan -mindepth 1 -delete 2>/dev/null || true
for d in internal archive journal; do find "/storage/$d" -mindepth 1 -delete 2>/dev/null || true; done
rm -f /storage/.varan-volume
systemctl stop update-minion.service
find /var/lib/varan-updater -mindepth 1 -maxdepth 1 ! -name leds-default ! -name leds.json -exec rm -rf {} +
systemctl start update-minion.service
rm -rf "$PKG" /var/tmp/varan-image-stage /var/lib/varan-image/done

# machine-id, SSH-ключи и ключ туннеля этой платы убирает capture.sh в копии: без ключей хоста
# SSH на эту плату перестал бы пускать до снятия образа
# Остатки стокового образа: пакет заголовков ядра и демо
rm -f /opt/linux-headers-*.deb
rm -rf /opt/v4l2_opencv_demo
apt-get clean
rm -rf /var/lib/apt/lists/*

# ── Пользователь ──
if id "$OLD_USER" >/dev/null 2>&1; then
	systemctl stop lightdm.service || true
	loginctl terminate-user "$OLD_USER" 2>/dev/null || true
	sleep 2
	pkill -KILL -u "$OLD_USER" 2>/dev/null || true
	sleep 2
	usermod -l "$NEW_USER" -d "/home/$NEW_USER" -m -c "$NEW_USER" "$OLD_USER"
	groupmod -n "$NEW_USER" "$OLD_USER"
	sed -i "s/^$OLD_USER:/$NEW_USER:/" /etc/subuid /etc/subgid
	sed -i "s/^autologin-user=$OLD_USER\$/autologin-user=$NEW_USER/" /etc/lightdm/lightdm.conf.d/22-orangepi-autologin.conf
	# Правило стока для profile-sync-daemon
	sed -i "s/^$OLD_USER ALL=/$NEW_USER ALL=/" /etc/sudoers
	visudo -c >/dev/null
else
	echo "пользователь $NEW_USER уже переименован"
fi
[[ -z "$NEW_PASS" ]] || echo "$NEW_USER:$NEW_PASS" | chpasswd
unset NEW_PASS
# Автовход на консоли (tty1 и последовательный порт): стоковые drop-in в /usr/lib указывают orangepi, без него
# agetty падает и перезапускается каждые 10 с. Одноимённый drop-in в /etc их перекрывает
for unit in getty@ serial-getty@; do
	stock=/usr/lib/systemd/system/$unit.service.d/override.conf
	[[ -f "$stock" ]] || continue
	mkdir -p "/etc/systemd/system/$unit.service.d"
	sed "s/--autologin $OLD_USER /--autologin $NEW_USER /" "$stock" > "/etc/systemd/system/$unit.service.d/override.conf"
done
# Копии учётных записей хранят старое имя и стоковый пароль
for f in passwd group shadow gshadow; do cp -p "/etc/$f" "/etc/$f-"; done
passwd -l root
rm -rf "/home/$NEW_USER"/{.bash_history,.cache,.xsession-errors*,.sudo_as_admin_successful,Downloads/*} /root/.bash_history /root/.cache
# Ядро в пакете запускается от orangepi: drop-in переживает обновления пакета.
# XAUTHORITY — для юнита выпусков по 1.0.2 (DISPLAY=:0); в новых юнит без DISPLAY, ядро создаёт EGL через GBM
mkdir -p /etc/systemd/system/media-center.service.d
cat > /etc/systemd/system/media-center.service.d/user.conf <<EOF
[Service]
User=$NEW_USER
Group=$NEW_USER
Environment=XAUTHORITY=/home/$NEW_USER/.Xauthority
EOF
echo "ещё упоминают $OLD_USER в /etc:"
grep -rlw "$OLD_USER" /etc 2>/dev/null | grep -vE '^/etc/(hostname|hosts|orangepi-release|apt/)' || true

# ── Первый запуск ──
install -m 0755 "$HERE/varan-firstboot.sh" /usr/local/sbin/varan-firstboot
install -m 0644 "$HERE/varan-firstboot.service" /etc/systemd/system/varan-firstboot.service
systemctl daemon-reload
systemctl enable varan-firstboot.service
rm -f /var/lib/varan-image/firstboot.done
date '+%F %T' > /var/lib/varan-image/sealed

systemctl start lightdm.service || true
sync
echo "== $(date '+%F %T') готово: выпуск $TAG, пользователь $NEW_USER"
