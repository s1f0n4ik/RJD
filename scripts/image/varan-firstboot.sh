#!/usr/bin/env bash
# Первый запуск платы из образа: свой machine-id, SSH-ключи и ключ wstunnel, корневой раздел на весь диск.
# Запускается разовой службой varan-firstboot.service; по завершении ставит отметку и больше не выполняется.
# Повторный запуск безопасен: каждый шаг сам проверяет, нужен ли он.
set -uo pipefail

MARK=/var/lib/varan-image/firstboot.done
LOG=/var/log/varan-firstboot.log
exec >>"$LOG" 2>&1
echo "== $(date '+%F %T') первый запуск"

fail=0
run() {
	echo "-- $*"
	"$@" || { echo "!! не удалось: $*"; fail=1; }
}

# machine-id: в образе пустой; systemd при загрузке выдаёт временный, здесь он записывается на диск.
# У стоковых образов Orange Pi он общий на все платы — одинаковый DHCP client-id и device_id ядра.
machine_id() {
	if [[ ! -s /etc/machine-id ]] || mountpoint -q /etc/machine-id; then
		mountpoint -q /etc/machine-id && umount /etc/machine-id
		rm -f /etc/machine-id
		systemd-machine-id-setup
	fi
	ln -sf /etc/machine-id /var/lib/dbus/machine-id
	echo "machine-id: $(cat /etc/machine-id)"
}

ssh_keys() {
	ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1 || ssh-keygen -A
}

wstunnel_key() {
	[[ -d /etc/wstunnel ]] || return 0
	if [[ ! -s /etc/wstunnel/server.env ]]; then
		umask 077
		echo "WSTUNNEL_SECRET_PATH=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')" > /etc/wstunnel/server.env
	fi
}

# Корневой раздел — последний на диске; растягивается до конца диска, затем ФС (ext4 растёт без размонтирования)
expand_root() {
	local part disk num start size total end
	part=$(findmnt -no SOURCE /)
	disk=/dev/$(lsblk -no PKNAME "$part")
	num=$(cat "/sys/class/block/$(basename "$part")/partition")
	start=$(cat "/sys/class/block/$(basename "$part")/start")
	size=$(cat "/sys/class/block/$(basename "$part")/size")
	total=$(cat "/sys/class/block/$(basename "$disk")/size")
	end=$((start + size))
	echo "корень $part на $disk: раздел $num, конец $end из $total секторов"
	# Меньше 64 МиБ до конца диска — уже растянут
	if (( total - end > 131072 )); then
		# У GPT запасная таблица в конце диска: сначала переносится в новый конец
		if sfdisk -d "$disk" | grep -q '^label: gpt'; then
			sfdisk --relocate gpt-bak-std "$disk"
		fi
		echo ", +" | sfdisk --no-reread --no-tell-kernel -N "$num" "$disk"
		partx -u -n "$num" "$disk"
	fi
	resize2fs "$part"
	df -h /
}

run machine_id
run ssh_keys
run wstunnel_key
run expand_root

if (( fail == 0 )); then
	mkdir -p "$(dirname "$MARK")"
	date '+%F %T' > "$MARK"
	echo "== готово"
else
	echo "== были ошибки, при следующей загрузке шаги повторятся"
fi
exit 0
