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
  - ALSA equaliser (10 bands, preamp, balance, presets) and a real-time spectrum analyser (one fixed hi-fi style display, no options; computed in the page without Web Audio, so it starts by itself with no tap or click)
  - Dark/Light themes


## Development

The page (`app/js`) and the server (`index.ts`, `fetcher.ts`, shared types in `api.ts`) are TypeScript. `make` type-checks both and rebuilds the files that are committed as JavaScript: `app/cyp.js`, `app/cyp.css` and the compiled server files (`index.js`, `fetcher.js`, `eq.js`, `eq-math.js`, `spectrum.js`, `spectrum-frame.js`, `spectrum-pcm.js`, `guard.js`, `fs-safe.js`, `loop-guard.js`, `transfer.js`). `npm test` runs the unit tests (sync ETA, equaliser, spectrum audio chunks, request guards, atomic writes) with plain node. Run it after changing any source, then commit the built files too, so `node .` keeps working without a build step.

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

Endpoints: `GET /fetch/settings`, `POST /fetch/settings` (JSON: `enabled`, `url`, `key`, `dir`, `intervalMinutes`, `rsgain`, `maxStreams`), `POST /fetch/run`. Automatic runs check every minute and sync when the interval has passed.

#### Fast sync (transfer.ts)

The copy uses several connections at once and keeps them open (HTTP keep-alive):

- **Probe first.** For a big plan (more than 200 MB or more than 50 files) cyp measures the link with `GET /api/probe?mb=N` (random bytes, no disk) with 1, 2, 4 and 8 streams for 2 s each, and writes 32 MB into the target folder to see how fast it takes writes. The smaller of the two is the ceiling, shown as "Link ... (network)" or "(disk)". A device without `/api/probe` is simply not probed.
- **1 to 8 streams.** A controller checks the speed every 3 s: one more stream is tried while it pays off (and every 60 s), errors and "503 busy" halve the number, and a stream that makes things slower is taken away. The server can set the limit with the `X-Max-Streams` header; without that header cyp assumes an old device and uses at most 4 (starting with 2). The setting **Max streams** (empty = automatic) sets an upper limit of your own, 1 to 8.
- **Small files** are copied in parallel, one stream each. **Files above 32 MiB** are split into Range segments (8 to 64 MiB) that are written into one preallocated `.part` file; when the device does not send `Accept-Ranges` and a strong `ETag`, the file is copied as one stream like before.
- **Resume.** An interrupted big file keeps its `.part` and a `<name>.part.ranges.json` next to it (the done ranges, saved every 32 MiB or 5 s after a flush to disk); the next run asks only for the missing parts, with `If-Range` so that a changed file starts again from zero. A `.part` without a valid range file, and any `.part` older than 7 days, is removed at the start of a run. Small files start again.
- **Verification.** The size is always checked; when the file list has a `sha256` for a file, the copy is checked against it (on the fly for one-stream files, after the last segment for big files).
- **Old devices keep working:** no ranges, probe, keep-alive or `X-Max-Streams` means one plain GET per file with at most 4 in parallel.

`GET /fetch/status` has these fields besides the old ones: `phase` (`idle`, `listing`, `probing`, `copying`, `tagging`, `updating`), `streams`, `streamsMax`, `ceilingBytesPerSecond` (the probe, raised by any better 3 s window; `null` = not measured), `limit` (`network`, `disk` or empty), `currentFiles`, `bytesPerSecond` and `etaSeconds` (speed as an exponentially weighted average over 15 s, from the server), `resumedBytes`. The page still computes its own 15 s speed from `bytesDone`.

To sync directly from the HA add-on instead of the box (same protocol), enter the add-on's address (for example `http://192.168.8.233:8100`) and its token as Device address and Key.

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

A strip under the player shows the spectrum of what MPD plays, like an old hi-fi analyser. It is one fixed display with **no options** (nothing to set on the EQ page, nothing saved on the server or in the browser): log-scale 1/3-octave bands from 20 Hz to 16 kHz (29 bands, the lowest centred on 20.6 Hz), flat weighting (none), smoothing 0.7, a level range of -85 to -25 dB, LED-segmented bars with a classic green, yellow and red gradient, peak markers that hold 500 ms and then fall, no mirror, no radial view. A row of frequency labels (20, 50, 100, 200, 500, 1k, 2k, 5k, 10k Hz) runs along the bottom of the strip, each centred under the band that contains that frequency; the row takes 14 px off the bars, the strip stays 96 px high. All of these numbers are constants in one file, `app/js/spectrum-preset.ts`; change them there and run `make`. The strip hides itself when it is not set up.

The strip is computed and drawn by the page itself, in plain JavaScript, **without Web Audio** (a browser keeps an `AudioContext` suspended until the user has tapped the page; nothing here uses one, so no tap, click or key press is needed). CYP plays through MPD on the server, so the browser has no audio of its own. The server therefore forwards the audio it reads from MPD's fifo output over the WebSocket `/spectrum` (the same one-time ticket as the MPD connection) as small binary chunks (mono, 16 bit, 44100 Hz, 40 ms each: 3540 bytes, 25 a second, **88.5 kB/s = 0.71 Mbit/s** per page that watches). The page gives every chunk a start time on its own clock (`performance.now()`), 60 ms after it arrived for the first chunk and back to back after that (a fixed jitter buffer that absorbs network jitter), and every drawn frame (30 a second, `requestAnimationFrame`) it takes the audio whose time has come into a ring of the latest 4096 samples and does what a Web Audio `AnalyserNode` does: Blackman window, 4096-point radix-2 FFT, magnitude divided by 4096, smoothing over time with constant 0.7 per frame, dB, then the band table, LED bars and peak markers of the preset (`app/js/spectrum-dsp.ts`, `app/js/spectrum-bars.ts`). The server does no FFT, it only converts bytes. The picture is about 60 ms plus half the analyser window (about 45 ms) behind the FIFO.

- No tap, click or key press is needed and no browser flag: the strip starts as soon as the page is on screen and audio arrives.
- While the tab is hidden or the strip is hidden, the page tells the server it wants nothing, the server closes the FIFO (when no other page wants audio), the page stops drawing and forgets the audio. When playback stops, the drawing loop goes to sleep as soon as every bar and peak marker is down (about a second) and the next chunk wakes it. A lost connection is re-opened every 5 seconds.
- The server only reads the FIFO while some page shows the strip and the tab is visible. Nothing is sent while a page is hidden.
- The page needs a browser with a 2D canvas and `requestAnimationFrame` (`ResizeObserver` is used when present); without a canvas there is no strip. The cost is one 4096-point FFT per drawn frame and the drawing of 27 LED bars, and nothing at all while hidden or silent.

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

## Licenses

CYP's own code is under the ISC license (`package.json`, `LICENSE.txt`). The spectrum analyser (FFT, bands, LED bars) is CYP's own code, written from public standards (the Web Audio API specification, the equal-tempered scale); see `NOTICE`.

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
