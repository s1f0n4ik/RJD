# Чистый образ Orange Pi 5 Max

Образ для всех машин: система, библиотеки и выпуск приложения без исходников, профилей и
конфигураций. Роли (мастер, исполнитель) в образе не запущены — их включает приложение установки.

## Что внутри

| Что | Откуда |
|---|---|
| Orange Pi 1.0.4 Jammy (ядро 6.1.99-rockchip-rk3588, Xfce, автовход) | стоковый образ платы |
| часовой пояс Europe/Moscow, российские пулы NTP, без brltty | `prepare-5max.sh` |
| Docker CE + compose, exFAT (FUSE), библиотеки ядра (gRPC, protobuf, SRTP) | apt |
| GStreamer 1.28 в `/opt/gstreamer-1.28` | готовая сборка (Инструкция, шаг 1) |
| плагин декодера libv4l-rkmpp fde6cef | готовая сборка (Инструкция, шаг 2.1) |
| librknnrt 2.3.2, wstunnel 10.6.1 (порт 1688) | «Доп пакеты», готовый бинарник |
| автомонтирование внешних дисков `varan-media` | «Доп пакеты/system» |
| UART6 (`overlays=uart6-m1`, `/dev/ttyS6`) | `/boot/orangepiEnv.txt` |
| ядро media-center (выключено), служба обновления `update-minion`, индикация `varan-leds` | пакеты выпуска |
| образы контейнеров обеих ролей выпуска + база под `varan-base/*` | файлы выпуска |
| пакет установки ролей `/opt/varan-install` (без архивов образов) | файл выпуска |
| стоковые `usbdevice` (adbd, 5555), `xrdp` (3389), `cups` — отключены и замаскированы | `prepare-5max.sh` |
| индикация «роль не назначена»: оба светодиода вспыхивают дважды раз в 2 с | `status-leds.py` из репозитория поверх пакета, если он новее выпуска |
| пользователь `guard` (вместо `orangepi`), вход root закрыт | `seal.sh` |
| разовая служба `varan-firstboot` | `varan-firstboot.sh`, `.service` |

Нет: исходников, `/opt/RJD`, кэша сборки, профилей, `config.db`, реестра устройств, калибровок,
нейромоделей, журнала, тайлов карты, логов, `machine-id`, SSH-ключей хоста, ключа wstunnel.

## Первый запуск

Служба `varan-firstboot` (журнал `/var/log/varan-firstboot.log`, отметка
`/var/lib/varan-image/firstboot.done`):

- записывает свой `machine-id` (у стоковых образов Orange Pi он общий на все платы — одинаковый
  DHCP client-id и `device_id` ядра);
- создаёт SSH-ключи хоста и ключ wstunnel;
- растягивает корневой раздел до конца диска и ext4 без размонтирования.

Шаг, который не удался, повторится при следующей загрузке.

## Включить роль

```bash
cd /opt/varan-install/minion && sudo ./install.sh                         # исполнитель: ядро, сигналинг, хранилище
cd /opt/varan-install/master && sudo VARAN_UNATTENDED=1 ./install.sh      # мастер, корень /var/lib/varan
```

Образы уже загружены, файл выпуска не нужен. Флаги ядра платы — `/etc/default/media-center`
(`--gateway-ip`/`--detection-ip` = адрес мастера, `--modules`). Ядро работает от `guard`
(drop-in `/etc/systemd/system/media-center.service.d/user.conf`).

## Сборка

Плата: Orange Pi 5 Max со стоковым Orange Pi 1.0.4 Jammy на NVMe, интернет для apt.

1. Каталог с файлами на плате: `gst-1.28.tgz` (`tar -C /opt -czf gst-1.28.tgz gstreamer-1.28`
   с развёрнутой платы), `libv4l-rkmpp.so`, `wstunnel`, `librknnrt.so`, `system/` (из
   «Доп пакеты/system»), полный файл выпуска базы и дельты до нужного выпуска; если индикация в
   репозитории новее выпуска — `status-leds.py` из `status-leds/`.
2. Подготовка (ставит и запускает обе роли — так проверяется выпуск):
   ```bash
   sudo bash prepare-5max.sh <каталог> <полный файл> [<дельта> ...]
   ```
   Проверить: контейнеры healthy, ядро active, `/dev/ttyS6` после перезагрузки, `varan-leds` active.
3. Запечатывание — отдельной службой: переименование завершает процессы `orangepi`, в том числе SSH.
   Пароль — файлом с правами 600, скрипт удаляет его после чтения:
   ```bash
   sudo systemd-run --unit=varan-seal --collect bash seal.sh guard /tmp/.seal-pass <каталог скриптов>
   ```
   Дальше входить как `guard`. **Не перезагружать** до снятия образа.
4. Снятие (на самой плате, рабочий каталог в образ не попадает):
   ```bash
   sudo bash capture.sh /var/tmp/varan-capture orangepi5max-<номер>-<дата>-<sha>
   ```
   Корень копируется `rsync` в новую ext4 минимального размера с тем же UUID, меткой и набором
   признаков (их читает загрузчик), перед ней — область загрузчика и таблица разделов с диска.
   `machine-id`, ключи SSH и туннеля убираются только в копии. Результат — `.img.xz` и `.sha256`.

## Запись

`.img.xz` записывается на NVMe balenaEtcher'ом без распаковки (SSD от 16 ГБ). Загрузчик — в
SPI-флеше 5 Max; если плата с SSD не стартует, записать его по руководству Orange Pi.
