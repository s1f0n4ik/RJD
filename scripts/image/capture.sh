#!/usr/bin/env bash
# Снимает сжатый образ с запечатанной платы (после seal.sh, без перезагрузки), прямо на ней.
# Корень копируется rsync в новую ext4 минимального размера с тем же UUID и набором признаков
# (их читает загрузчик), перед ней — область загрузчика и таблица разделов с диска.
# Раздел в образе маленький; на плате его растягивает служба varan-firstboot при первом запуске.
#
#   sudo bash capture.sh <каталог результата> <имя образа без расширения>
#
# Результат: <имя>.img.xz и <имя>.img.xz.sha256. Каталог результата и рабочий каталог в образ не попадают.
set -euo pipefail

OUT=${1:?каталог результата}
NAME=${2:?имя образа}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
WORK="$OUT/work"
MNT="$WORK/mnt"
mkdir -p "$MNT"

ROOT=$(findmnt -no SOURCE /)
DISK=/dev/$(lsblk -no PKNAME "$ROOT")
NUM=$(cat "/sys/class/block/$(basename "$ROOT")/partition")
START=$(cat "/sys/class/block/$(basename "$ROOT")/start")
UUID=$(blkid -s UUID -o value "$ROOT")
LABEL=$(blkid -s LABEL -o value "$ROOT")
FEATURES=$(dumpe2fs -h "$ROOT" 2>/dev/null | sed -n 's/^Filesystem features:[[:space:]]*//p' | tr ' ' '\n' | grep -vE '^(needs_recovery|)$' | paste -sd,)
INODE=$(dumpe2fs -h "$ROOT" 2>/dev/null | sed -n 's/^Inode size:[[:space:]]*//p')
[[ -f /var/lib/varan-image/sealed && -f /etc/systemd/system/varan-firstboot.service ]] || { echo "плата не запечатана (seal.sh)" >&2; exit 1; }
echo "корень $ROOT ($LABEL $UUID), раздел $NUM с сектора $START на $DISK; признаки: $FEATURES"

# Тишина на диске: контейнеры, рабочий стол и логи
systemctl stop lightdm.service docker.service docker.socket containerd.service 2>/dev/null || true
journalctl --rotate >/dev/null 2>&1 || true
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
for d in /var/log /var/log.hdd; do
	[[ -d $d ]] || continue
	find "$d" -type f \( -name '*.gz' -o -name '*.[0-9]' -o -name '*.old' \) -delete
	find "$d" -type f -exec truncate -s 0 {} +
done
find /home /root -maxdepth 2 \( -name '.xsession-errors*' -o -name '.cache' -o -name '.bash_history' -o -name '.lesshst' \
	-o -name '.sudo_as_admin_successful' \) -exec rm -rf {} +
find /tmp /var/tmp -mindepth 1 -maxdepth 1 ! -path "$OUT" ! -path "$OUT/*" -exec rm -rf {} + 2>/dev/null || true
sync

EXCLUDES=(--exclude=/proc/* --exclude=/sys/* --exclude=/dev/* --exclude=/run/* --exclude=/tmp/* --exclude=/mnt/*
	--exclude=/media/* --exclude=/lost+found --exclude=/storage/media/* --exclude=/var/log.hdd/* --exclude="$OUT")
USED=$(du -sxb "${EXCLUDES[@]}" / | cut -f1)
# Запас на служебные структуры ext4 и журнал; лишнее потом срежет resize2fs -M
FS_BYTES=$(( (USED * 13 / 10 + 1024 * 1048576) / 1048576 * 1048576 ))
echo "занято $((USED / 1048576)) МиБ, ФС под копию $((FS_BYTES / 1048576)) МиБ"

FS="$WORK/root.ext4"
rm -f "$FS"
truncate -s "$FS_BYTES" "$FS"
mkfs.ext4 -q -F -L "$LABEL" -U "$UUID" -I "$INODE" -b 4096 -O "none,$FEATURES" "$FS"
mount -o loop "$FS" "$MNT"
trap 'mountpoint -q "$MNT" && umount "$MNT"' EXIT
rsync -aHAXx --numeric-ids --info=stats1 "${EXCLUDES[@]}" / "$MNT/"
# У Orange Pi (orangepi-ramlog) /var/log — zram, а дисковый /var/log виден через /var/log.hdd:
# в образ на место /var/log ложится дисковое содержимое, /var/log.hdd остаётся пустой точкой монтирования
if mountpoint -q /var/log.hdd; then
	rsync -aHAX --numeric-ids /var/log.hdd/ "$MNT/var/log/"
elif mountpoint -q /var/log; then
	rsync -aHAX --numeric-ids /var/log/ "$MNT/var/log/"
fi
for d in proc sys dev run mnt media; do mkdir -p "$MNT/$d"; done
mkdir -p "$MNT/tmp" && chmod 1777 "$MNT/tmp"
# Следы этой платы — только в копии: свои machine-id, ключи SSH и туннеля плата из образа создаст при первом запуске
: > "$MNT/etc/machine-id"
rm -f "$MNT/var/lib/dbus/machine-id" "$MNT"/etc/ssh/ssh_host_* "$MNT/etc/wstunnel/server.env" \
	"$MNT"/var/lib/NetworkManager/*.lease "$MNT/var/lib/NetworkManager/timestamps" "$MNT/var/lib/NetworkManager/seen-bssids" \
	"$MNT/var/lib/NetworkManager/secret_key" "$MNT/var/lib/systemd/random-seed" "$MNT/var/lib/docker/engine-id" \
	"$MNT/var/lib/varan-image/firstboot.done" "$MNT/var/lib/varan-image/sealed"
find "$MNT/etc/NetworkManager/system-connections" -mindepth 1 -delete 2>/dev/null || true
umount "$MNT"
trap - EXIT
e2fsck -fy "$FS" >/dev/null || [[ $? -le 1 ]]
resize2fs -M "$FS" >/dev/null 2>&1
BLOCKS=$(dumpe2fs -h "$FS" 2>/dev/null | sed -n 's/^Block count:[[:space:]]*//p')
# 256 МиБ сверху: первая загрузка пишет журналы до того, как раздел растянется
BLOCKS=$(( BLOCKS + 65536 ))
resize2fs "$FS" "$BLOCKS" >/dev/null 2>&1
FS_BYTES=$(( BLOCKS * 4096 ))
truncate -s "$FS_BYTES" "$FS"
e2fsck -fn "$FS" >/dev/null

IMG="$OUT/$NAME.img"
rm -f "$IMG" "$IMG.xz"
# Область загрузчика и таблица разделов — как на диске; раздел — под размер копии
dd if="$DISK" of="$IMG" bs=512 count="$START" status=none
truncate -s $(( START * 512 + FS_BYTES )) "$IMG"
sfdisk -d "$DISK" | sed -E "/^$(echo "$ROOT" | sed 's#/#\\/#g') *:/ s/size= *[0-9]+/size=$(( FS_BYTES / 512 ))/" \
	| grep -vE '^(device|last-lba):' | sfdisk --no-reread --no-tell-kernel -q "$IMG"
dd if="$FS" of="$IMG" bs=4M seek=$(( START * 512 )) oflag=seek_bytes conv=notrunc,sparse status=none
rm -f "$FS"

# Проверка: разметка, ФС, UUID и загрузочные файлы
LOOP=$(losetup -fP --show "$IMG")
trap 'losetup -d "$LOOP"' EXIT
sfdisk -d "$IMG"
fsck.ext4 -fn "${LOOP}p$NUM" >/dev/null
[[ "$(blkid -s UUID -o value "${LOOP}p$NUM")" == "$UUID" ]]
mount -o ro "${LOOP}p$NUM" "$MNT"
ls "$MNT/boot/Image" "$MNT/boot/orangepiEnv.txt" "$MNT/usr/local/sbin/varan-firstboot" >/dev/null
[[ ! -s "$MNT/etc/machine-id" ]]
umount "$MNT"
losetup -d "$LOOP"
trap - EXIT
rmdir "$MNT" "$WORK" 2>/dev/null || true

xz -T0 -6 -f "$IMG"
(cd "$OUT" && sha256sum "$NAME.img.xz" > "$NAME.img.xz.sha256")
ls -la "$OUT"

systemctl start containerd.service docker.service lightdm.service 2>/dev/null || true
echo "== готово: $OUT/$NAME.img.xz"
