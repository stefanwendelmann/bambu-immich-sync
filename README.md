<p align="center">
  <a href="https://bambulab.com/" title="Bambu Lab">
    <img src="https://upload.wikimedia.org/wikipedia/commons/f/f4/BambuLab_logo.svg" alt="Bambu Lab" width="220">
  </a>
  &nbsp;&nbsp;→&nbsp;&nbsp;
  <img src="https://raw.githubusercontent.com/stefanwendelmann/bambu-immich-sync/main/docs/assets/video-sync.svg" alt="Timelapse video sync" width="100">
  &nbsp;&nbsp;→&nbsp;&nbsp;
  <a href="https://immich.app/" title="Immich">
    <img src="https://raw.githubusercontent.com/immich-app/immich/main/design/immich-logo.svg" alt="Immich" width="100">
  </a>
</p>

<h1 align="center">Bambu Immich Sync</h1>

Automatically copy completed Bambu Lab timelapse videos to an Immich album.

This independent community project is not affiliated with Bambu Lab or Immich. It has been tested with a Bambu Lab P2S and Immich; other printers and storage layouts have not been verified.

## What it does

- Reads timelapses from the printer over implicit FTPS and uploads them with the official Immich CLI.
- Processes names matching `video_<letters, digits, underscores or hyphens>.mp4`; ignores temporary videos, thumbnails and 3MF files.
- Checks that a video is stable before downloading it. The original on the printer is never changed or deleted.
- Keeps sync state and local video copies across container restarts. Immich can recognize duplicate content.
- Optionally listens to the printer over MQTT and starts a sync after a print ends.

## Quick start

You need Docker with Compose, network access to the printer and Immich, the printer's IP address or host name and **LAN access code**, and an **Immich API key**. In Immich, create a key under account settings → **API Keys**, with permissions for uploading assets and reading and assigning them to albums.

On Linux or macOS:

Use a new directory: these download commands overwrite an existing `.env`.

```sh
mkdir -p bambu-immich-sync && cd bambu-immich-sync
curl -fsSLO https://raw.githubusercontent.com/stefanwendelmann/bambu-immich-sync/main/compose.yaml
curl -fsSL https://raw.githubusercontent.com/stefanwendelmann/bambu-immich-sync/main/.env.example -o .env
${EDITOR:-nano} .env
```

On Windows, use PowerShell instead:

```powershell
New-Item -ItemType Directory -Force bambu-immich-sync | Out-Null
Set-Location bambu-immich-sync
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/stefanwendelmann/bambu-immich-sync/main/compose.yaml" -OutFile "compose.yaml"
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/stefanwendelmann/bambu-immich-sync/main/.env.example" -OutFile ".env"
notepad .env
```

Set at least these values in `.env`, then save it:

```dotenv
BAMBU_HOST=192.168.1.50
BAMBU_ACCESS_CODE=your-printer-lan-access-code
IMMICH_INSTANCE_URL=https://immich.example.com/api
IMMICH_API_KEY=your-immich-api-key
IMMICH_ALBUM_NAME=Bambu Lab Timelapses
```

Choose the album name you want; it is created if needed. The API URL normally ends in `/api` and must be reachable from the container. Keep `.env` private: do not commit it or share your access code or API key.

Earlier examples used the album name `Bambu Timelapses`. Existing `.env` files keep that name; retain it if you want to continue using the same album.

Start the service and view its logs:

```sh
docker compose pull
docker compose up -d
docker compose logs -f --tail 50
```

The default image is [stefanwendelmann/bambu-immich-sync](https://hub.docker.com/r/stefanwendelmann/bambu-immich-sync) on Docker Hub. Look for `discovered`, then `upload_start` and `upload_complete`. By default a newly discovered video must wait until the next sync interval before it can be uploaded. Press `Ctrl+C` to stop viewing logs without stopping the service.

## Configuration

Set environment variables in `.env`. Values shown as required have no default. The example file uses the defaults for optional settings.

| Variable | Default | Accepted values and meaning |
| --- | --- | --- |
| `BAMBU_HOST` | required | Printer host name or IP address |
| `BAMBU_ACCESS_CODE` | required | Printer LAN access code |
| `BAMBU_FTPS_PORT` | `990` | Implicit FTPS port, integer `1`–`65535` |
| `BAMBU_REMOTE_PATH` | `/timelapse` | Absolute printer directory containing videos |
| `BAMBU_TLS_VERIFY` | `false` | `true`: verify the printer certificate; `false`: accept it without verification for FTPS and MQTT |
| `IMMICH_INSTANCE_URL` | required | Absolute HTTP(S) Immich API URL, normally ending in `/api`; HTTPS is recommended |
| `IMMICH_API_KEY` | required | Immich API key with upload and album permissions |
| `IMMICH_ALBUM_NAME` | `Bambu Lab Timelapses` | Destination album name |
| `SYNC_INTERVAL` | `300` | Seconds between runs, integer at least `10` |
| `SYNC_TRIGGER` | `interval` | `interval`: scheduled sync only; `mqtt`: also sync after a print |
| `BAMBU_MQTT_PORT` | `8883` | Printer MQTT TLS port, integer `1`–`65535` |
| `SYNC_DELAY_AFTER_PRINT` | `60` | Delay after a print ends in seconds, integer `0`–`86400` |
| `STABILITY_CHECK_INTERVAL` | `0` | Second check in the same run: integer `1`–`120` seconds; `0` disables it |
| `DELETE_LOCAL_AFTER_UPLOAD` | `false` | `true`: delete the local copy after confirmed upload; `false`: keep it |
| `RUN_ONCE` | `false` | `true`: run one immediate cycle and exit; `false`: run continuously |
| `DATA_DIR` | `/data` | Container directory for state and videos; if changed, update the Compose volume mount to match |

For boolean settings, use lowercase `true` or `false`. Only `true` enables the setting.

### When is a video uploaded?

A video must have the same size and modification time at two checks:

- With the default `STABILITY_CHECK_INTERVAL=0`, the second check happens in a later run, at least `SYNC_INTERVAL` seconds after the first observation.
- Set `STABILITY_CHECK_INTERVAL=30` to wait 30 seconds and check again during the same run. A stable video can then be uploaded without waiting for another full interval.

These checks reduce the chance of uploading a file that is still being written; they cannot detect changes that preserve both size and modification time.

### Optional: sync after a print finishes

For example, set:

```dotenv
SYNC_TRIGGER=mqtt
SYNC_INTERVAL=21600
SYNC_DELAY_AFTER_PRINT=60
STABILITY_CHECK_INTERVAL=30
```

The service subscribes directly to the printer's MQTT status over TLS 1.2 using the LAN access code. No separate broker or serial number is needed, and no printer commands are sent. A transition from an active print to `FINISH` or `FAILED` triggers a normal sync after the configured delay. The first status after startup or reconnection does not itself trigger a sync.

The interval remains a fallback. Scheduled runs are skipped while a known print is active or paused; an ongoing run is not interrupted. The service waits up to ten seconds for an initial status, and falls back to the interval if no status is available or MQTT disconnects. Missed transitions are not replayed. `RUN_ONCE=true` runs one immediate cycle without MQTT, and with the default stability setting a newly discovered video may need another run.

This reduces FTP requests in normal use, but it is not proven to fix an unresponsive printer FTP service.

## Updating and managing the service

```sh
docker compose ps                 # show container status
docker compose logs -f --tail 50  # view logs
docker compose down               # stop; keep data
docker compose up -d              # start, or apply .env changes
docker compose pull              # download an updated image
docker compose up -d              # recreate using the new image
```

The `data` directory contains the persistent state and cached videos. Allow enough disk space; `DELETE_LOCAL_AFTER_UPLOAD=true` removes only the local copy after a confirmed upload.

## Security and limitations

- The default `BAMBU_TLS_VERIFY=false` encrypts the printer connection but does not verify its identity. Use it only on a trusted network; never expose the printer's FTPS or MQTT ports to the internet. This setting does not disable Immich TLS verification.
- Implicit FTPS and TLS 1.2 are used for the printer. Other printer models and directory layouts may behave differently.
- A Docker-internal Immich hostname works only when the containers share an appropriate Docker network.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Container does not start | Check required settings and `docker compose logs --tail 100`. |
| Printer is unreachable | Check DNS/IP, FTPS port `990`, LAN access code and firewall rules. |
| MQTT trigger does not work | Check port `8883` and logs for `mqtt_connected`, `mqtt_disconnected`, `mqtt_error` and `print_finished`. The interval fallback remains active. |
| Immich rejects or cannot receive uploads | Check the URL, including `/api`, and the API key and permissions for the correct account. |
| Video is not yet in the album | Wait for the second stability check; check logs for `upload_complete`. Set `STABILITY_CHECK_INTERVAL` to check within one run. |

## Development

```sh
npm ci
npm test
```

Source code and releases are on [GitHub](https://github.com/stefanwendelmann/bambu-immich-sync). See the [MIT license](https://github.com/stefanwendelmann/bambu-immich-sync/blob/main/LICENSE).

## Logos and trademarks

The Bambu Lab logo is from [Lwde on Wikimedia Commons](https://commons.wikimedia.org/wiki/File:BambuLab_logo.svg), licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). The Immich logo is loaded from the [official Immich project](https://github.com/immich-app/immich/blob/main/design/immich-logo.svg). Logos are shown only to identify compatibility; trademarks belong to their respective owners.
