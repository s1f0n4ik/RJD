#!/usr/bin/env bash
# Подготовка стоковой Orange Pi 5 Max (Orange Pi 1.0.4 Jammy) к снятию чистого образа:
# система, библиотеки и выпуск приложения — только готовые файлы, без исходников и сборки.
#
#   sudo bash prepare-5max.sh <каталог> <файл выпуска полный> [<дельта> ...]
#
# В каталоге: gst-1.28.tgz (/opt/gstreamer-1.28 целиком), libv4l-rkmpp.so (fde6cef, без шима),
# librknnrt.so (2.3.2), wstunnel (10.6.1), system/{wstunnel.service,varan-media,varan-media@.service,90-varan-media.rules};
# необязательно status-leds.py — индикация новее выпуска (например, «роль не назначена» для 1.0.1).
# Файлы выпуска ставятся по порядку: сначала полный, затем дельты. Обе роли ставятся и запускаются —
# так проверяется выпуск; seal.sh потом снимает роли, оставляя образы контейнеров и пакет установки ролей.
# Каждый шаг отмечается в $DONE и повторно не выполняется.
set -euo pipefail

STAGE=$(cd "${1:?каталог с файлами}" && pwd)
shift
[[ $# -ge 1 ]] || { echo "нужен хотя бы один файл выпуска" >&2; exit 1; }
UPDATES=("$@")
DONE=/var/lib/varan-image/done
PKG=/var/tmp/varan-pkg
export DEBIAN_FRONTEND=noninteractive
mkdir -p "$DONE"

step() {
	local name=$1; shift
	if [[ -f "$DONE/$name" ]]; then echo "== $name: сделано раньше"; return; fi
	echo "== $name: начало $(date '+%F %T')"
	"$@"
	touch "$DONE/$name"
	echo "== $name: готово $(date '+%F %T')"
}

system_setup() {
	timedatectl set-timezone Europe/Moscow
	printf 'pool 0.ru.pool.ntp.org iburst\npool 1.ru.pool.ntp.org iburst\n' > /etc/chrony/sources.d/ru-pool.sources
	chronyc reload sources || true
	# Источник docker на aliyun без ключа ломает apt update
	rm -f /etc/apt/sources.list.d/docker.list
	install -m 0755 -d /etc/apt/keyrings
	curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
	chmod a+r /etc/apt/keyrings/docker.asc
	echo "deb [arch=arm64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu jammy stable" \
		> /etc/apt/sources.list.d/docker.list
	apt-get update
	apt-get purge -y brltty brltty-x11 || true
	# Только то, что нужно для работы: Docker, exFAT для дисков записи, библиотеки ядра (gRPC, protobuf, SRTP)
	apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-compose-plugin \
		exfatprogs exfat-fuse libgrpc++1 libprotobuf23 libprotobuf-lite23 libsrtp2-1 libsqlite3-0 rsync
	systemctl enable --now docker
	docker compose version
}

libs() {
	rm -rf /opt/gstreamer-1.28
	tar -xzf "$STAGE/gst-1.28.tgz" -C /opt
	chown -R root:root /opt/gstreamer-1.28
	bash -c 'source /opt/gstreamer-1.28/env.sh && gst-inspect-1.0 --version && gst-inspect-1.0 rockchipmpp >/dev/null'
	# Плагин аппаратного декодера: стоковый подвешивает браузер при смене раскладки (Инструкция, шаг 2.1)
	local p=/usr/lib/aarch64-linux-gnu/libv4l/plugins/libv4l-rkmpp.so
	[[ -f /var/backups/libv4l-rkmpp.so.orig ]] || cp "$p" /var/backups/libv4l-rkmpp.so.orig
	install -m 0644 "$STAGE/libv4l-rkmpp.so" "$p"
	nm -S -D "$p" | grep -q "0000000000000068 D libv4l2_plugin"
	if [[ -f /usr/lib/librknnrt.so ]] && ! grep -a -q "librknnrt version: 2.3.2" /usr/lib/librknnrt.so; then
		mv /usr/lib/librknnrt.so /var/backups/librknnrt.so.orig
	fi
	install -m 0644 "$STAGE/librknnrt.so" /usr/lib/librknnrt.so
	ldconfig
	grep -a -o -m1 "librknnrt version[^)]*)" /usr/lib/librknnrt.so
}

wstunnel_setup() {
	install -m 0755 "$STAGE/wstunnel" /usr/local/bin/wstunnel
	install -m 0644 "$STAGE/system/wstunnel.service" /etc/systemd/system/wstunnel.service
	mkdir -p /etc/wstunnel
	# Ключ временный: seal.sh его удаляет, свой ключ плата создаёт при первом запуске
	if [[ ! -s /etc/wstunnel/server.env ]]; then
		echo "WSTUNNEL_SECRET_PATH=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')" > /etc/wstunnel/server.env
		chmod 600 /etc/wstunnel/server.env
	fi
	systemctl daemon-reload
	systemctl enable --now wstunnel.service
	sleep 2
	systemctl is-active wstunnel
}

disks() {
	install -m 0755 "$STAGE/system/varan-media" /usr/local/sbin/varan-media
	install -m 0644 "$STAGE/system/varan-media@.service" /etc/systemd/system/
	install -m 0644 "$STAGE/system/90-varan-media.rules" /etc/udev/rules.d/
	mkdir -p /storage/media /storage/archive /storage/internal /storage/journal
	chown 1000:1000 /storage/archive /storage/internal /storage/journal
	systemctl daemon-reload
	udevadm control --reload
}

stock_services() {
	# Стоковые службы Orange Pi, открытые в сеть: adbd на 5555 (запускает usbdevice), удалённый рабочий стол
	# xrdp на 3389, печать. Без конфигурации и падают: точка доступа hostapd (перезапуск каждые 2 с),
	# dnsmasq (порт 53 занят systemd-resolved). Автообновления Ubuntu: систему меняют только выпуски, а
	# unattended-upgrade с блокировкой dpkg сорвал бы установку ядра (dpkg -i в install.sh).
	# Маскируются, чтобы обновление пакетов не включило их обратно
	local units=(usbdevice.service xrdp.service xrdp-sesman.service cups.service cups.socket cups.path
		hostapd.service dnsmasq.service apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service)
	local u
	for u in "${units[@]}"; do
		systemctl cat "$u" >/dev/null 2>&1 || continue
		systemctl disable --now "$u" || true
		systemctl mask "$u"
	done
	pkill -x adbd || true
	printf 'APT::Periodic::Update-Package-Lists "0";\nAPT::Periodic::Unattended-Upgrade "0";\n' > /etc/apt/apt.conf.d/20auto-upgrades
	systemctl reset-failed || true
}

uart6() {
	# UART6 (RS485 платы SPARK, XS7) — /dev/ttyS6 после перезагрузки
	local env=/boot/orangepiEnv.txt
	ls /boot/dtb/rockchip/overlay/*uart6-m1.dtbo >/dev/null
	if grep -q '^overlays=' "$env"; then
		grep -q '^overlays=.*\buart6-m1\b' "$env" || sed -i 's/^overlays=\(.*\)$/overlays=\1 uart6-m1/; s/^overlays= /overlays=/' "$env"
	else
		echo 'overlays=uart6-m1' >> "$env"
	fi
	grep '^overlays=' "$env"
}

no_splash() {
	# Без заставки plymouth. lightdm гасит её на tty1 одновременно с запуском X на vt7, и запрос переключения
	# консоли иногда теряется: X навсегда ждёт vt7 (VT_WAITACTIVE), рабочий стол не поднимается.
	# bootlogo=false убирает картинку, plymouth.enable=0 — сам plymouth в initramfs и в systemd
	local env=/boot/orangepiEnv.txt
	if grep -q '^bootlogo=' "$env"; then sed -i 's/^bootlogo=.*/bootlogo=false/' "$env"; else echo 'bootlogo=false' >> "$env"; fi
	if grep -q '^extraargs=' "$env"; then
		grep -q '^extraargs=.*\bplymouth\.enable=0\b' "$env" || sed -i 's/^extraargs=\(.*\)$/extraargs=\1 plymouth.enable=0/; s/^extraargs= /extraargs=/' "$env"
	else
		echo 'extraargs=plymouth.enable=0' >> "$env"
	fi
	grep -E '^(bootlogo|extraargs)=' "$env"
}

app() {
	local f tag dir
	for f in "${UPDATES[@]}"; do
		tag=$(basename "$f" .tar)
		dir="$PKG/$tag"
		rm -rf "$dir"
		mkdir -p "$dir"
		tar -xf "$f" -C "$dir"
		echo "==> $tag"
		# Исполнитель первым: он ставит ядро и службу обновления; мастер — без вопросов, корень /var/lib/varan
		(cd "$dir/minion" && bash ./install.sh)
		(cd "$dir/master" && VARAN_UNATTENDED=1 bash ./install.sh)
	done
	docker ps --format '{{.Names}} {{.Image}} {{.Status}}'
}

leds_override() {
	# Скрипт индикации новее, чем в выпуске (status-leds.py в каталоге): ставится поверх пакета службы обновления.
	# Включение роли (install.sh исполнителя) ставит пакет заново и возвращает версию из выпуска
	[[ -f "$STAGE/status-leds.py" ]] || { echo "нет $STAGE/status-leds.py — индикация из выпуска"; return 0; }
	install -m 0644 "$STAGE/status-leds.py" /opt/varan-updater/leds/status-leds.py
	systemctl restart varan-leds.service
}

step system system_setup
step libs libs
step wstunnel wstunnel_setup
step disks disks
step stock-services stock_services
step uart6 uart6
step no-splash no_splash
step app app
step leds leds_override
echo "== ВСЁ ГОТОВО $(date '+%F %T')"
