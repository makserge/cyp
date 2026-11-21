# CYP: Control Your Player

CYP is a web-based frontend for [MPD](https://www.musicpd.org/), the Music Player Daemon. You can use it to control the playback without having to install native application(s). It works in modern web browsers, both desktop and mobile.

## Screenshots

![](misc/screen1.png) ![](misc/screen2.png)


## Features
  - Control the playback, queue, volume
  - Save and load playlists
  - Browse the library by artists/albums/directories
  - Display album art via native MPD calls (no need to access the library; requires MPD >= 0.21)
  - App sync: pulls new audio files from the phone/car app, with progress bar, speed and time left
  - ALSA equaliser (10 bands, preamp, balance, presets) and a real-time spectrum analyser
  - Dark/Light themes


## Development

The page (`app/js`) and the server (`index.ts`, `fetcher.ts`, shared types in `api.ts`) are TypeScript. `make` type-checks both and rebuilds the files that are committed as JavaScript: `app/cyp.js`, `app/cyp.css` and the compiled server files (`index.js`, `fetcher.js`, `eq.js`, `eq-math.js`, `spectrum.js`, `spectrum-math.js`, `spectrum-frame.js`, `guard.js`, `fs-safe.js`, `loop-guard.js`). `npm test` runs the unit tests (sync ETA, equaliser, spectrum maths, request guards, atomic writes) with plain node. Run it after changing any source, then commit the built files too, so `node .` keeps working without a build step.

## Installation

Make sure you have a working MPD setup first and Node version >= 10

```sh
git clone https://github.com/ondras/cyp.git && cd cyp
npm i
node .
```

Point your browser to http://localhost:8080 to open the interface. Specifying a custom MPD address can be done:
  1. using `MPD_HOST` and `MPD_PORT` environment variables, or
  1. via a `server` querystring argument (`?server=localhost:6655`).

### Other programs

Optional tools used by some features. Install them on the machine that runs cyp:

- `mpc` - the MPD command-line client. Needed for the second sync to refresh the library after new files arrive.
- `amixer` and the `alsaequal` plugin - only for the equaliser (see ALSA equaliser below).
- `rsgain` - optional, for auto gain: writes ReplayGain tags to the files the second sync copies (see below).

Example on Debian or Raspberry Pi OS: `sudo apt install mpc`. rsgain is in the package list of many distributions and at https://github.com/complexlogic/rsgain.

### Folder permissions

cyp runs as a normal user. The second sync writes new files into the MPD music folder, so that user needs write access there. Without it the sync stops at once with "cyp cannot write to ...".

On Debian, MPD's music folder is often owned by `mpd` and not writable by others. One way to fix it: add the cyp user to the `mpd` group and make the folder group-writable:

```sh
sudo usermod -aG mpd $USER          # log out and in afterwards
sudo chmod g+w /var/lib/mpd/music  # or your music_directory
```

Check with `test -w /var/lib/mpd/music && echo writable`. If you run cyp in Docker, mount the music folder read-write.

## Instalation - Docker

Alternatively, you can use Docker to run CYP.

```sh
git clone https://github.com/ondras/cyp.git && cd cyp
docker build -t cyp .
docker run --network=host cyp
```

## Installation - Apache ProxyPass

If you want to run CYP as a service and proxy it through Apache2, you will need to enable several modules.

    # a2enmod proxy
    # a2enmod proxy_http
    # a2enmod proxy_wstunnel
    # a2enmod proxypass


To present CYP in a virutal folder named "music" (https://example.com/music/) add the following to your site config.


    # MPD daemon
	RewriteEngine on						# Enable the RewriteEngine
	RewriteCond %{REQUEST_FILENAME} !-f		# If the requested file isn't a file
	RewriteCond %{REQUEST_FILENAME} !-d		# And if it isn't a directory
	RewriteCond %{REQUEST_URI} .*/music$	# And if they only requested /music instead of /music/
	RewriteRule ^(.+[^/])$ %{REQUEST_URI}/ [QSA,L,R=301] # Then append a trailing slash

	ProxyPass /music/ http://localhost:3366/	# Proxy all request to /music/ to the CYP server (running on the same server as apache)
	ProxyWebsocketFallbackToProxyHttp Off		# Don't fallback to http for WebSocket requests

	# Rewrite WebSocket requests to CYP WebSocket requets, (also converts wss to ws)
	RewriteEngine on
	RewriteCond %{HTTP:Upgrade} websocket [NC]
	RewriteCond %{HTTP:Connection} upgrade [NC]
	RewriteRule ^/music/?(.*) "ws://localhost:3366/$1" [P,L]

## Installation - nginx

    location /music/ {
      proxy_pass_header  Set-Cookie;
      proxy_set_header   Host               $host;
      proxy_set_header   X-Real-IP          $remote_addr;
      proxy_set_header   X-Forwarded-Proto  $scheme;
      proxy_set_header   X-Forwarded-For    $proxy_add_x_forwarded_for;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection "Upgrade";
      proxy_set_header Host $host;
      proxy_pass http://localhost:8080/;
    }



## Second sync (fetcher)

The server part is written in TypeScript (`fetcher.ts`) and compiled to `fetcher.js` by `make`. Run `make` again after changing it.

Set it up in the Settings page, section **App sync**: enable it, enter the car app's address and key, then **Save** and **Sync now**. The result appears in the read-only box below the buttons, one item per line.

cyp can pull audio files from the RSS Downloader phone app over the local network. It copies new files into the MPD music folder (the default, from `music_directory`, can be changed), keeping the folder structure of the device app (`Album/CD 1/01.mp3` lands in the same subfolders), tags them with ReplayGain when `rsgain` is enabled, and runs `mpc update` on the folder so MPD sees them. Settings are stored in `fetch.json` (created on first save; the key is kept there, readable only by the owner).

The target folder: a **new installation** (no `fetch.json` yet, or one without a `dir` entry) starts with `/srv/share/mpd/music/income`, created on first sync. `FETCH_DEFAULT_DIR` changes that default. An **existing installation keeps what it saved**: an empty Folder still means MPD's `music_directory`, so an update never moves the target and never downloads the library a second time. To use the new default on an existing installation, type the path into the Folder field and save. The form shows the folder that is really used ("Syncs into: ..."). The folder should be inside MPD's `music_directory`, otherwise MPD is not told about new files. Subfolders that are symbolic links are refused. The key field has an eye button to show or hide it (hidden by default).

While a sync runs, the settings page shows a progress bar (bytes copied of bytes to copy, and files done of total), the current speed (averaged over the last 15 seconds) and the time left ("about 3 min left"). The totals come from the sizes in the device app's file list, summed before the copy starts (`bytesTotal` of `GET /fetch/status`). If a file has no size in that list (`bytesUnknown`), the bar is indeterminate and no percentage or time is shown. The bar stays after the end in the colour of the outcome (done, stopped, failed).

Endpoints: `GET /fetch/settings`, `POST /fetch/settings` (JSON: `enabled`, `url`, `key`, `dir`, `intervalMinutes`, `rsgain`), `POST /fetch/run`. Automatic runs check every minute and sync when the interval has passed.

`rsgain` needs the [rsgain](https://github.com/complexlogic/rsgain) command-line tool, and `mpc` must be installed. With auto gain on, cyp runs `rsgain easy <folder>` on the whole synced folder after each sync that added files. Check that your rsgain version skips files that already have ReplayGain tags; otherwise a large folder takes a long time on every sync.

## ALSA equaliser

The **EQ** page has a 10-band graphic equaliser (31 Hz to 16 kHz, -12 to +12 dB), presets, reset, on/off, a preamp and a balance. It drives the ALSA plugin `alsaequal` with `amixer`; cyp itself never touches the audio. The server starts `amixer` without a shell and with fixed arguments: control names come from a fixed list, values are whole numbers checked to be in range, and the ALSA device name (`EQ_DEVICE`, default `equal`) must match a strict pattern. The last settings are saved in `eq.json` (`EQ_SETTINGS` changes the path) and applied again when cyp starts. `GET /eq`, `POST /eq` (JSON) and `POST /eq/reset` are served like the other endpoints of cyp: there is no login, so run cyp only on a trusted network.

Install the plugin and amixer (Debian / Raspberry Pi OS):

```sh
sudo apt install alsa-utils libasound2-plugin-equal
```

Define the plugin in `/etc/asound.conf` (or `~/.asoundrc`):

```
ctl.equal {
    type equal;
}

pcm.plugequal {
    type equal;
    # the real sound card; change to your device, e.g. "plughw:0,0"
    slave.pcm "plughw:0,0";
}

pcm.equal {
    type plug;
    slave.pcm plugequal;
}
```

and send MPD's sound through it, in `mpd.conf`:

```
audio_output {
    type   "alsa"
    name   "Equalised output"
    device "equal"
    mixer_type "software"
}
```

Restart MPD. `amixer -D equal scontrols` must list `00. 31 Hz` to `09. 16 kHz`. The plugin keeps its curve in a file (`/usr/share/alsa/alsaequal.bin`), which the user running cyp must be able to write and the user running MPD must be able to read.

If amixer or the plugin is missing (the Home Assistant add-on and the Docker image do not include them), the page says so, settings are still saved, and nothing else breaks.

Notes: alsaequal has no preamp, so the preamp here is a dB shift of all ten bands (headroom). **The real range of the plugin** (the LADSPA plugin caps `Eq10X2`, read from its descriptor) is **-48 to +24 dB**, and its percent is linear over that range: 0 % = -48 dB, 100 % = +24 dB, 1 % = 0.72 dB, 0 dB = 66.67 %. The page offers -12 to +12 dB for the bands and for the preamp (so a band plus the preamp can reach +-24 dB, still inside the plugin's range; above +12 dB the page shows a "clipping risk" hint). A flat band is set to 67 % (+0.24 dB: `amixer` takes whole percents); all dB maths is exact and only the final value of each channel is rounded. The balance is a real level difference: the far channel gets an extra attenuation of 48 dB * |balance| / 100 (balance +-100 = the far channel is practically off, like a real balance control), the near channel is unchanged, and the result is clamped to the plugin's range and then converted to percent. If you prefer a real volume control for them, set `EQ_PREAMP_CONTROL` and/or `EQ_BALANCE_CONTROL` to the name of an ALSA control (for example a `softvol` control), `EQ_CONTROL_DEVICE` (default `default`) to its device and `EQ_PREAMP_RANGE_DB` (default `-24,0`) to the dB range of that control. With another plugin or version, check its range (`amixer -D equal contents`, or `analyseplugin caps`) and set `EQ_ZERO_PERCENT` (the percent that is 0 dB, default 66.67) and `EQ_PERCENT_PER_DB` (percent per dB, default 100/72 = 1.3889). Example: 0 dB at 70 % and 1 % per dB: `EQ_ZERO_PERCENT=70 EQ_PERCENT_PER_DB=1`.

## Spectrum analyser

A strip with 32 log-spaced bands (20 Hz to 20 kHz) as LED-style segmented bars with peak-hold markers sits under the player; tap it to switch between a compact and a large view. It hides itself when it is not set up.

All the work happens on the server, so every client shows the same picture and the page does no analysis: the server reads the audio, runs a 2048-point FFT (Hann window, a new frame every 40 ms = 25 frames per second at most; `SPECTRUM_FFT=1024` halves the cost and the resolution of the low bands for a very slow machine), maps it to the 32 bands, applies automatic gain (AGC, so quiet and loud tracks both use the full height), bar fall-off, peak hold and the visual delay, and sends ready-to-draw frames (per band: lit segments and peak segment, plus a time stamp, 72 bytes) over the WebSocket `/spectrum` (same one-time ticket as the MPD connection). The page only paints them. The FIFO is only read and the FFT only runs while a page shows the strip, the tab is visible and audio is playing.

The audio comes from an MPD `fifo` output, which gets the same audio as the sound card, paced by playback. Add to `mpd.conf` and restart MPD:

```
audio_output {
    type   "fifo"
    name   "spectrum"
    path   "/run/mpd/spectrum.fifo"
    format "44100:16:2"
}
```

Do not put the FIFO in `/tmp`: with systemd `PrivateTmp` MPD and cyp do not share it, and any local user could create the path first. `/run/mpd/` is created by the Debian MPD package and is writable by MPD; cyp needs read access to the FIFO. `SPECTRUM_FIFO` changes the path the server reads (it must be the same as in `mpd.conf`). The format must stay `44100:16:2`. If cyp runs in Docker, share that path with the container. Without the fifo output the strip stays hidden and the EQ page shows this snippet.

**Switching the analyser off.** On a very slow machine tick "Show spectrum analyser" off on the EQ page (saved as `enabled` in `spectrum.json`, also `POST /spectrum/settings` with `{"enabled": false}`). The server then does no spectrum work at all: the FIFO is not opened, no analysis, delay line or JIT warm-up runs, every `/spectrum` WebSocket is closed (reason "Spectrum analyser is disabled") and new ones are answered 503. Every page hides the strip and the other spectrum controls and opens no WebSocket; it only checks `GET /spectrum/settings` every 4 seconds, so ticking the box on again shows the strip on all pages within a few seconds (at once on the page that changed it). `SPECTRUM_ENABLED=0` (or `false`, `off`, `no`) in the environment forces the analyser off at start; it can be switched on again from the page. A page that cannot read the setting behaves as before.

Settings (on the EQ page, saved in `spectrum.json`, also `GET`/`POST /spectrum/settings`): segments, AGC on/off and release time, peak hold time, peak fall speed, bar fall speed and a visual delay of 0 to 500 ms. MPD feeds the fifo slightly ahead of the sound card (by the buffer of the ALSA output), so a small positive visual delay usually aligns the picture best; try 100 to 300 ms. The delay can only hold the picture back: values from -200 to 0 are accepted but act like 0, because the analyser cannot show audio that has not been read yet. The best value depends on your sound card and was not measured here.

## Security of the web interface

cyp has no login: run it only on a trusted network. As a protection against other web pages, every request is checked: the `Host` header must be `localhost`, a loopback address, the machine's own host name (also with `.local`) or one of its own IP addresses, or a name from `ALLOWED_HOSTS` (comma separated, e.g. `ALLOWED_HOSTS=cyp.lan,player.example.com`; needed behind a reverse proxy or when you open cyp by a DNS name). This stops DNS rebinding, so a page cannot read `GET /fetch/settings` (which contains the sync key). A request with an `Origin` header (from a browser page) must come from the same host and port, and the same check is made for WebSocket connections. Every `POST` must send `Content-Type: application/json` (the page does; for curl add `-H "Content-Type: application/json"`). A malformed request URL such as `//` is answered with 400, and a stray error is logged without stopping the server.

To restart cyp after a crash, use systemd: `misc/cyp.service.template` has `Restart=on-failure` (`make service`).

## Changing the port

...is done via the `PORT` environment variable. If you use Docker, the `-e` switch does the trick:

```sh
docker run --network=host -e PORT=12345 cyp
```

## Password-protected MPD

Create a `passwords.json` file in CYPs home directory. Specify passwords for available MPD servers:

```json
{
  "localhost:6600": "my-pass-1",
  "some.other.server.or.ip:12345": "my-pass-2"
}
```

Make sure that hostnames and ports match those specified via the `server` querystring argument (defaults to `localhost:6600`).

## Technology
  - TypeScript
  - Connected to MPD via WebSockets (using the [ws2mpd](https://github.com/ondras/ws2mpd/) bridge)
  - Token-based access to the WebSocket endpoint (better than an `Origin` check)
  - Written using [*Custom Elements*](https://developer.mozilla.org/en-US/docs/Web/Web_Components/Using_custom_elements)
  - Responsive layout via Flexbox
  - CSS Custom Properties
  - SVG icons (Material Design)
  - Album art retrieved directly from MPD (and cached via localStorage)
