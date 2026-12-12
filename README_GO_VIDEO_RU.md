# Go Video 0.1.6

Клиент VK Видео для BMW iDrive 7 (MGU ID7) на основе RideTube. В этой тестовой версии доступны гостевой каталог, поиск, просмотр публичных роликов и сохранение в медиатеку. Каталог показывает последний сохранённый список и обновляет его в фоне.

## Установка и обновление через MGU Store

1. Откройте **Settings → Add source**.
2. Введите `SImpleBit23/go-video` и выберите **Releases**. Если Store просит URL каталога, укажите адрес ниже.
3. Откройте **Store → Go Video** и выберите **Install** или **Update**.

```text
https://github.com/SImpleBit23/go-video/releases/download/catalog/catalog.json
```

Тег [`catalog`](https://github.com/SImpleBit23/go-video/releases/tag/catalog) содержит список версий, зависимостей и контрольных сумм. Сами пакеты доступны в [релизе 0.1.6](https://github.com/SImpleBit23/go-video/releases/tag/v0.1.6). При обновлении повторно добавлять источник не нужно.

Если у MGU нет доступа к сети, можно использовать USB-пакет. Скопируйте папку `mgu-repo` в корень флешки и откройте **Store → USB → Go Video**.

## Проверка на MGU

- Откройте каталог и выполните поиск. Закройте приложение и откройте снова, чтобы проверить, появляется ли сохранённый список до завершения фонового обновления.
- Запустите из каталога публичный ролик, которого ещё нет в медиатеке. Проверьте первый кадр, звук, паузу и STOP. Звук и картинка загружаются отдельными дорожками, поэтому ролик не должен вставать после первых секунд. Для роликов без раздельных дорожек используется объединённый файл.
- Скачайте ролик в медиатеку и проверьте воспроизведение из «Скачанных».

На MGU подтверждены запуск видео (0.1.2) и установка по сети (0.1.4). Исправления 0.1.6 проверены на компьютере с Python, FFmpeg и Node 8 из комплекта, на машине ещё нет. Время старта видно в журнале: `journalctl -u st-govideo-d.service | grep "started after"`.

## Сборка

```powershell
python tools/build_go_video.py --sdk-dir oap-sdk --output ../Go_Video_0.1.6_test_USB
```

Нужны Python, Node.js и локальная копия BMW OAP SDK. После изменений интерфейса собирайте с SDK. Зависимости сверяются по `tools/dependency-lock.json`. Артефакты MGU Store, для которых в списке указано только имя файла, положите в `vendor-artifacts` из оригинального каталога Store.

Проверки:

```powershell
node tests/test_vk.js
node tests/test_ui.js
vendor-artifacts/node8.exe tests/test_play.js
python tests/test_split.py
```

Служба работает на Node 8 машины, поэтому `test_play.js` запускайте именно на нём. `test_media.py` и полный `test_split.py` требуют FFmpeg (`GO_VIDEO_TEST_FFMPEG`), второй ещё и Linux или WSL.

## Источники и лицензия

Основа — [RideTube](https://github.com/JustAnotherPU/ridetube), ревизия `caaaaf9596e8df2478b60e644d08f08ebb5e0d9a`. См. [лицензию](LICENSE), [сторонние компоненты](THIRD_PARTY_LICENSES) и [документацию RideTube](UPSTREAM_README.md).
