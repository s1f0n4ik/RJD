# Сервер парка машин

Портал для администраторов парка и точка входа в приложения машин RJD из закрытых сетей. Мастер каждой машины держит одно исходящее соединение на порт 10443 сервера, внутри него идут запросы к приложению машины. VPN и входящие порты на машинах не нужны.

Один контейнер `server-monitor` (Python 3.12, FastAPI, SQLite) и контейнер `coturn` для видео. Оба работают в сети хоста.

| Порт | Назначение |
|---|---|
| 10443/TCP | туннели агентов машин (`wss://…/agent`); `MONITOR_AGENTS_PORT` |
| 8443/TCP | портал парка; `MONITOR_PORTAL_PORT` |
| 8445/TCP | приложения машин, если сервер без домена; `MONITOR_MACHINES_PORT` |
| 3478/UDP и TCP, 49160–49200/UDP | coturn: видео через сервер. Если на хосте уже есть другой coturn — `MONITOR_TURN_PORT` и `MONITOR_TURN_RELAY_PORTS` |

Данные, сертификаты, релизы и тайлы карты лежат в `/var/lib/monitor` (переменная `MONITOR_HOST_DATA`).

## Установка

Сборка из корня репозитория: портал собирается из `server-monitor/frontend` вместе со стилями `shit/frontend`.

```sh
docker compose -f server-monitor/docker-compose.yml build
```

Первичная настройка: собственный УЦ, сертификат сервера и первый администратор. Пароль вводится в терминале, не короче 12 символов.

```sh
docker compose -f server-monitor/docker-compose.yml run --rm --no-deps monitor init \
    --domain monitor.example.ru --ip 10.1.2.3 --admin a.petrov --name "Петров А. В."
docker compose -f server-monitor/docker-compose.yml up -d
```

- `--domain` — необязательный. С доменом каждая машина открывается на своём поддомене `<имя адреса>.<домен>:8443`, для этого нужна DNS-запись `*.<домен>`. Без домена портал открывается по IP, а машина выбирается на портале и открывается на порту 8445: в одном браузере открыта одна машина.
- `--ip` — адреса, по которым к серверу обращаются машины и браузеры; повторяется.
- `/var/lib/monitor/ca.pem` — корневой сертификат. Его загружают на машины в раздел «Удалённый доступ» и ставят в браузеры администраторов.

Портал: `https://<домен или IP>:8443/`. Порт 8443 всегда открывает портал; приложение машины открывается кнопкой «Открыть» в карточке. Без входа сервер не отдаёт ничего, кроме формы входа. После пяти неудачных попыток вход с этого адреса блокируется на 5 минут. Прежние адреса `…:8443/_monitor/…` перенаправляются на новые; под `/_monitor/` остаются API портала (им пользуются приложения установки) и SSH через сервер.

Без домена приложение машины работает на том же IP, что и портал, но на другом порту: cookie сервера у них общие. Открывайте так только машины, которым доверяете как порталу; при домене машины и портал — разные сайты.

За NAT, где внешние порты отличаются от тех, что слушает сервер: `MONITOR_PUBLIC_AGENTS_PORT`, `MONITOR_PUBLIC_PORTAL_PORT`, `MONITOR_PUBLIC_MACHINES_PORT`.

## Карта

Карта портала офлайновая: те же файлы, что у журнала машины (каталог `journal` дополнительного пакета). Их копируют в `/var/lib/monitor/journal` на сервере (внутри контейнера — `MONITOR_MAP_DIR`, по умолчанию `/var/lib/monitor/journal`):

```
journal/map/style.json
journal/map/glyphs/…
journal/map/sprite/…
journal/tiles/russia.mbtiles
```

Без этих файлов экран «Карта» сообщает, что карта недоступна; остальной портал работает. Карта отдаётся только после входа.

## Администраторы и сертификаты

```sh
docker exec -it server-monitor python -m monitor admin add k.smirnova --name "Смирнова К. О."
docker exec -it server-monitor python -m monitor admin passwd k.smirnova
docker exec server-monitor python -m monitor admin disable k.smirnova
docker exec server-monitor python -m monitor admin enable k.smirnova
docker exec server-monitor python -m monitor admin list
```

Смена пароля и отключение закрывают все сессии администратора. Действия из консоли попадают в журнал действий от имени «консоль сервера».

Сертификат собственного УЦ продлевается сам за 30 дней до конца. Сертификат заказчика для портала — `python -m monitor cert --portal cert.pem key.pem`, для порта агентов (публичный УЦ, машины без загруженного корневого сертификата) — `--agents`. Пара проверяется до замены; сервер подхватывает новый сертификат в течение часа или после перезапуска.

## Резервная копия

Копия — каталог данных целиком; ключ УЦ `ca.key` в ней обязателен, без него машины не узнают сервер. В архиве ключи и секреты, поэтому он создаётся только для владельца (`umask 077`) в закрытом каталоге.

Каталог берётся из монтирования работающего контейнера, а не из переменной оболочки: Compose может читать `MONITOR_HOST_DATA` из своего `.env`.

```sh
DATA=$(docker inspect server-monitor --format '{{range .Mounts}}{{if eq .Destination "/var/lib/monitor"}}{{.Source}}{{end}}{{end}}')
test -f "$DATA/monitor.db" -a -f "$DATA/ca.key" -a -f "$DATA/server.json" || { echo "not a server data directory: $DATA"; exit 1; }
install -d -m 700 /root/monitor-backup
docker compose -f server-monitor/docker-compose.yml stop monitor
(umask 077 && tar -C "$(dirname "$DATA")" -czf /root/monitor-backup/monitor-$(date +%F).tar.gz "$(basename "$DATA")")
docker compose -f server-monitor/docker-compose.yml start monitor
stat -c '%a %n' /root/monitor-backup/*.tar.gz
```

Восстановление — распаковать архив в родительский каталог `$DATA` при остановленном контейнере и запустить его.

## Проверки

Короткие проверки на временных данных, без внешней сети:

```sh
docker run --rm --entrypoint python varan/server-monitor:latest tests/b1-check.py
docker run --rm --entrypoint python varan/server-monitor:latest tests/fleet-check.py
```

`tests/tunnel-compat-check.py` и `tests/b2-check.py` берут агент из `remote-agent/` репозитория: их запускают из исходников, не из образа.
