# Памятка: образ Orange Pi 5 Max, выпуск 1.0.2

| | |
|---|---|
| Файл | `dist/orangepi5max-1.0.2-2026-12-05-07e825a.img.xz` на ПК сборщика (1,97 ГБ; без сжатия 8,9 ГБ) |
| sha256 | `85c18132030d4300bfc83e8531b4decf4b5b2a51d097a5d05b27683a350f5d03` (файл `.sha256` рядом) |
| Выпуск | 1.0.2 = `2026-12-05-0123-07e825a` (тег `v1.0.2`), база обновлений 1.0.0 = `2026-12-03-1905-979f0c7` |
| Плата | Orange Pi 5 Max, загрузка с NVMe (загрузчик — в SPI-флеше платы) |
| Запись | balenaEtcher на SSD от 16 ГБ, архив не распаковывать |
| Вход | пользователь **`guard`** (пароль — у ответственного за образ); `root` закрыт, права — через `sudo` |
| Снят | 05.12.2026 с эталонной платы 192.168.1.164; сборка — `scripts/image/` (README там же) |

Образ один на все машины. В нём система, библиотеки и выпуск 1.0.2, но **ни одна роль не запущена**
и нет ни профилей, ни конфигураций. Роль плате дают отдельно — приложением установки или вручную.
Пока роли нет, оба светодиода XS5 **вспыхивают дважды раз в 2 с**.

## Что в образе

| Что | Подробности |
|---|---|
| Система | Orange Pi 1.0.4 Jammy, ядро `6.1.99-rockchip-rk3588`, Xfce с автовходом `guard` (на консоли tty1 и последовательном порту ttyFIQ0 — тоже `guard`), часовой пояс Europe/Moscow, NTP — chrony с пулами `0/1.ru.pool.ntp.org`, brltty удалён |
| Видео | GStreamer 1.28 — `/opt/gstreamer-1.28`; исправленный плагин аппаратного декодера `libv4l-rkmpp` (fde6cef) |
| Нейросеть | рантайм NPU `librknnrt` 2.3.2 (`/usr/lib/librknnrt.so`), драйвер NPU 0.9.8 |
| Контейнеры | Docker CE + compose; **загружены** образы обеих ролей выпуска 1.0.2 (`varan/*:2026-12-05-0123-07e825a`) и база 1.0.0 (`varan-base/*`, от неё собираются дельты обновлений) |
| Ядро | media-center 1.0.2 установлен в `/opt/media-center`, **выключен** |
| Служба обновления | `update-minion` (+ `update-master`, выключен) в `/opt/varan-updater` |
| Светодиоды | `varan-leds` — индикация статуса на XS5 платы SPARK (Инструкция, 7.2) |
| UART6 | оверлей `uart6-m1`, порт `/dev/ttyS6` — RS485 платы SPARK на XS7 (Инструкция, 7.3) |
| Удалённый доступ | SSH; wstunnel 10.6.1 на порту 1688 (пускает только к SSH платы) |
| Внешние диски | автомонтирование USB-дисков записи в `/storage/media` (`varan-media`, exFAT через FUSE) |
| Пакет ролей | `/opt/varan-install`: `master/`, `minion/` (compose, `install.sh`, `rollback.sh`), `media-center.deb`, `updater.deb`, `manifest.json` — без архивов образов, они уже загружены |
| Первый запуск | разовая служба `varan-firstboot` |

**Чего нет:** исходников и репозитория, кэша сборки, профилей и `config.db`, реестра устройств
(`devices.json`), калибровок, нейромоделей, журнала обнаружений, тайлов карты, записей, логов,
`machine-id`, SSH-ключей хоста, ключа wstunnel, сетевых подключений кроме DHCP по умолчанию.

**Выключено из стока Orange Pi** (отключено и замаскировано, обновление пакетов их не включит):
`usbdevice` — USB-гаджет и `adbd` (Android Debug Bridge, был открыт на 5555), `xrdp` и
`xrdp-sesman` — удалённый рабочий стол (3389), `cups` — печать, `hostapd` — точка доступа Wi-Fi
(без конфигурации перезапускалась каждые 2 с), `dnsmasq` (порт 53 занят `systemd-resolved`, падал
при каждой загрузке), автообновления Ubuntu — `apt-daily.timer`, `apt-daily-upgrade.timer`,
`unattended-upgrades` (систему меняют только выпуски; `unattended-upgrade` с блокировкой dpkg сорвал
бы установку ядра). `apt` вручную работает как обычно.

## Что запускается и как

Порядок загрузки платы из образа:

| # | Что | Как запускается | Когда | Порт |
|---|---|---|---|---|
| 1 | `varan-firstboot` | systemd, разовая (`/usr/local/sbin/varan-firstboot`) — раньше SSH, туннеля, сети и Docker | только первая загрузка; дальше не запускается (отметка `/var/lib/varan-image/firstboot.done`) | — |
| 2 | Журналы, zram | стоковые `orangepi-ramlog` (`/var/log` в памяти, копия на диске — `/var/log.hdd`), `orangepi-zram-config` | каждая загрузка | — |
| 3 | Сеть, время | NetworkManager (DHCP на `enP3p49s0`), chrony | каждая загрузка | — |
| 4 | SSH | `ssh.service` | каждая загрузка | 22 |
| 5 | Туннель | `wstunnel.service`, ключ — `/etc/wstunnel/server.env` | каждая загрузка | 1688 |
| 6 | Docker | `docker.service` + `containerd` | каждая загрузка; контейнеров нет, пока не включена роль | — |
| 7 | Служба обновления платы | `update-minion.service`: `python3 -m app.main minion` в `/opt/varan-updater`, `Restart=always` | каждая загрузка | 8004 |
| 8 | Светодиоды | `varan-leds.service`: `python3 /opt/varan-updater/leds/status-leds.py`, `Restart=on-failure` | каждая загрузка | — |
| 9 | Рабочий стол | lightdm → автовход `guard` → Xfce на `:0`, только для монитора на HDMI; ядру X не нужен. Без заставки plymouth (`bootlogo=false`, `plymouth.enable=0` в `/boot/orangepiEnv.txt`): с ней X иногда навсегда ждал переключения на vt7 | каждая загрузка | — |

Сеть до включения ролей слушают только **22** (SSH), **1688** (туннель) и **8004** (служба обновления).

### Первый запуск (`varan-firstboot`)

Журнал — `/var/log/varan-firstboot.log`. Каждый шаг проверяет, нужен ли он:

1. записывает **свой `machine-id`** (у стоковых образов Orange Pi он общий на все платы, а от него
   зависят DHCP и `device_id` ядра);
2. создаёт **SSH-ключи хоста**;
3. создаёт **ключ wstunnel** (`/etc/wstunnel/server.env`);
4. растягивает **корневой раздел до конца диска** и ext4 без размонтирования.

Если шаг не удался, отметка не ставится, и при следующей загрузке всё повторится.

### Пока роль не включена

- **Светодиоды:** оба вместе вспыхивают дважды по 0,15 с, затем пауза; период 2 с — «Роль не назначена».
  Во время установки роли — попеременно по 0,5 с («Обновление и установка»), после неё — обычная
  индикация (запуск, затем норма).
- Веб-интерфейса нет (порт 80 не слушается), ядро не работает, контейнеров нет.
- Плату видно по SSH и службе обновления: `curl http://<IP>:8004/status` → `"roles": []`.

## Включение ролей

Образы уже на плате, файл выпуска не нужен:

```bash
cd /opt/varan-install/minion && sudo ./install.sh                       # исполнитель — на каждой плате с камерами
cd /opt/varan-install/master && sudo VARAN_UNATTENDED=1 ./install.sh    # мастер — один на сеть, корень /var/lib/varan
```

`install.sh` создаёт `/opt/varan-<роль>` (`.env` с версией, compose, `rollback.sh`), ставит пакеты
и поднимает контейнеры. Плата на обеих ролях — сначала исполнитель, потом мастер.

| Роль | Что появляется | Как запускается дальше | Порты |
|---|---|---|---|
| **Исполнитель** | ядро **media-center** — включается и стартует | systemd `media-center.service`: от `guard` (drop-in `media-center.service.d/user.conf`), EGL через GBM на `/dev/dri/renderD128` без X-сервера, доступ по группам службы `video`, `render` (до 5 попыток; если контекст не создан за 30 с — выход и перезапуск службой), флаги из `/etc/default/media-center`, окружение GStreamer 1.28, `Restart=always` | 7777 (+ WebRTC) |
| | `signaling-server` — сигналинг WebRTC | Docker, сеть хоста, `restart: unless-stopped` — поднимается вместе с Docker | 8765, 8766 |
| | `storage-service` — записи, архив, пул дисков | то же | 8001 |
| **Мастер** | `frontend` — веб-интерфейс (nginx) | Docker, сеть хоста, `unless-stopped` | **80** |
| | `fastapi` — бэкенд | то же | 8000 |
| | `camera-scanner` — поиск камер (WS-Discovery) | то же | 8002 |
| | `message-gateway` — шлюз CAN / WebSocket / Modbus (UART6), привилегированный, весь `/dev` | то же | 9090, 50051 |
| | `detection-service` — мастер обнаружений, журнал, отправка в АС КРСПС | то же | 8003, 50052 |
| | `remote-agent` — агент сервера парка | то же | 3478, 127.0.0.1:8006 |
| | `ssh-tunnel` — SSH через сервер парка | то же | только исходящие |
| | `update-master` — обновление всех плат сети | systemd, включается установщиком мастера | 127.0.0.1:8005 |

Флаги ядра платы — `/etc/default/media-center`, в образе — значения по умолчанию:

```
--modules=birdview,neural --varan-root=/var/lib/varan --rest-port=7777
--signaling-ip=127.0.0.1 --signaling-port=8765
--gateway-ip=127.0.0.1 --gateway-port=50051 --detection-ip=127.0.0.1 --detection-port=50052
```

На исполнителе без мастера `--gateway-ip` и `--detection-ip` — адрес мастера, `--modules` — под
плату; после правки `sudo systemctl restart media-center`. Пакет ядра этот файл больше не трогает.

## Где что лежит

| Путь | Что |
|---|---|
| `/opt/varan-install` | пакет установки ролей 1.0.2 |
| `/opt/varan-master`, `/opt/varan-minion` | появляются при включении роли: `.env` (версия), compose, откат |
| `/opt/varan-updater` | служба обновления и скрипт светодиодов |
| `/var/lib/varan-updater` | её состояние; `leds.json` — уровень выходов светодиодов |
| `/var/lib/varan` | корень данных мастера и ядра (пустой) |
| `/storage/{internal,archive,journal,media}` | записи, архив, журнал, внешние диски (пустые) |
| `/etc/default/media-center` | флаги ядра этой платы |
| `/boot/orangepiEnv.txt` | `overlays=uart6-m1` |
| `/var/log/varan-firstboot.log` | журнал первого запуска |

## Проверка платы из образа

```bash
cat /var/log/varan-firstboot.log                   # «== готово»
df -h /                                            # корень на весь SSD
cat /etc/machine-id                                # свой, не f9d13f64…
systemctl is-active update-minion varan-leds wstunnel docker
cat /run/varan-leds/state.json                     # "state": "setup" до включения ролей
curl -s http://127.0.0.1:8004/status               # "roles": []
sudo ss -tlnp                                      # наружу — только 22, 1688, 8004
ls -l /dev/ttyS6                                   # UART6
sudo cat /etc/wstunnel/server.env                  # ключ туннеля этой платы
# после включения ролей:
docker ps --format '{{.Names}} {{.Status}}'        # все healthy
systemctl is-active media-center                   # исполнитель
curl -s http://127.0.0.1:8004/status               # роли и номер 1.0.2
```

## Особенности

- Состояние светодиодов «Роль не назначена» — в пакете выпуска 1.0.2, скрипт из репозитория поверх
  пакета больше не ставится.
- **Имя хоста у всех плат одинаковое** — `orangepi5max`.
- Загрузка с только что записанного SSD ещё не проверялась; первый запуск проверен на эталонной
  плате (раздел растянулся 922 → 931,5 ГБ без размонтирования).
- Образ 1.0.2 снят с той же эталонной платы: запечатанная плата с 1.0.1 обновлена дельтой 1.0.2 и
  запечатана заново (`scripts/image/README.md`, «Новый выпуск на запечатанной плате»). Прежний
  `orangepi5max-1.0.1-2026-12-04-0d859fd` заменён этим.
- Прежний образ `orangepi5max-neural-2026-10-21-54e55a98` (конфигурация РСМ-2000, тайлы, общий
  `machine-id`, стоковый плагин декодера) больше не использовать.
