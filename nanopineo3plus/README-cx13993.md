# NanoPi NEO3 Plus Music Player

## Hardware

| Part | Notes |
| --- | --- |
| NanoPi NEO3 Plus | RK3528A, 1 GB LPDDR4 |
| microSD card | 1.5 TB SanDisk Ultra microSDXC |
| GaN AC/DC adapter | 12 V output with USB-C PD |
| PD trigger board | Fixed 12 V output |
| DC-DC buck converter | 12 V to 5 V, 3 A or more |
| USB audio card (CX31993, AUDIO) | USB-C |
| TPA3110 amplifier board | 12 V |
| Speakers | Matched to amplifier output |
| USB drive (optional) | FAT32, exFAT, or ext4. Plugs into USB-A. Used for auto-sync (section 7) |

## Power

```
Wall AC --> GaN AC/DC (12 V PD) --> PD trigger (12 V)
                                      |-- 12 V --> TPA3110 amplifier
                                      |-- 12 V --> DC-DC buck (12 V to 5 V)
                                                     |-- 5 V --> NanoPi NEO3 Plus (USB-C)
                                                     |-- 5 V --> USB audio card (USB-C)
```

## Wiring

1. DC-DC 5 V output to NanoPi USB 2.0 Type-C port.
2. USB audio card USB-C port to the same link.
3. USB drive to NanoPi USB 3.0 Type-A port.
4. USB audio card analog L, R, GND to TPA3110 inputs.
5. TPA3110 outputs to speakers.
6. PD trigger 12 V to TPA3110 supply input.
7. PD trigger 12 V to DC-DC input.

Connect all grounds together: DC-DC, NanoPi, DAC, amplifier.

## 1. Flash the SD card

Image: `rk3528-sd-debian-trixie-core-6.1-arm64-20260914.img.gz`
Download folder: <https://drive.google.com/drive/folders/1sU0GEwCoXhCJFbwXfHpzB44AsC4-CR0q>

1. Install [balenaEtcher](https://etcher.balena.io/).
2. Choose **Flash from file** and select the `.img.gz` file. Do not extract it.
3. Choose the microSD card.
4. Click **Flash!** and wait for verification to finish.
5. Insert the card into the NanoPi and power on.

## 2. First login

```bash
ssh root@<IP_ADDRESS>
```

```
User Name: root
Password:  fa
```

```bash
passwd root
```

## 3. Base system setup

### 3.1 Set Debian mirrors

```bash
apt update
apt install -y netselect-apt
cd /tmp
netselect-apt -c germany -t 10 -a amd64 -n stable
mv /etc/apt/sources.list /etc/apt/sources.list.orig 2>/dev/null || true
mv /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list.d/debian.sources.orig 2>/dev/null || true
cp /tmp/sources.list /etc/apt/sources.list
apt update
```

### 3.2 Install packages

```bash
apt full-upgrade -y
timedatectl set-timezone Europe/Berlin
apt install -y exfatprogs ntfs-3g rsync mpd mpc alsa-utils libasound2-plugin-equal samba
getent group mpd || groupadd --system mpd
id mpd 2>/dev/null || useradd --system --no-create-home --gid mpd --shell /usr/sbin/nologin mpd
usermod -aG mpd mpd
```

## 4. Configure MPD and the DAC output

```bash
systemctl enable --now mpd
systemctl status mpd
aplay -l
aplay -L
speaker-test -D hw:CARD=AUDIO,DEV=0 -c 2 -t sine -l 1
speaker-test -D plughw:CARD=AUDIO,DEV=0 -c 2 -t sine -l 1
```

```bash
cat > /etc/asound.conf << 'EOF'
ctl.equal {
    type equal;
    controls "/var/lib/mpd/alsaequal.bin";
}

pcm.plugequal {
    type equal;
    controls "/var/lib/mpd/alsaequal.bin";
    slave.pcm "plughw:CARD=AUDIO,DEV=0";
}

pcm.equal {
    type plug;
    slave.pcm plugequal;
}
EOF

cat > /etc/mpd.conf << 'EOF'
user                   "mpd"
music_directory        "/var/lib/mpd/music"
playlist_directory     "/var/lib/mpd/playlists"
db_file                "/var/lib/mpd/tag_cache"
state_file             "/var/lib/mpd/state"
sticker_file           "/var/lib/mpd/sticker.sql"

bind_to_address        "localhost"
port                   "6600"

auto_update            "yes"

audio_output {
    type        "alsa"
    name        "USB audio card"
    device      "equal"
    mixer_type  "software"
}

audio_output {
    type   "fifo"
    name   "spectrum"
    path   "/run/mpd/spectrum.fifo"
    format "44100:16:2"
}
EOF

systemctl restart mpd
mpc update
mpc status
amixer -D equal scontrols
amixer -D equal sset '00. 31 Hz' 67%
ls -l /var/lib/mpd/alsaequal.bin
chgrp mpd /var/lib/mpd/alsaequal.bin
chmod 664 /var/lib/mpd/alsaequal.bin
ls -l /var/lib/mpd/alsaequal.bin
```

Expected output:

```
Updating DB (#1) ...
volume:100%   repeat: off   random: off   single: off   consume: off
volume:100%   repeat: off   random: off   single: off   consume: off
Simple mixer control '00. 31 Hz',0
Simple mixer control '01. 63 Hz',0
Simple mixer control '02. 125 Hz',0
Simple mixer control '03. 250 Hz',0
Simple mixer control '04. 500 Hz',0
Simple mixer control '05. 1 kHz',0
Simple mixer control '06. 2 kHz',0
Simple mixer control '07. 4 kHz',0
Simple mixer control '08. 8 kHz',0
Simple mixer control '09. 16 kHz',0
Simple mixer control '00. 31 Hz',0
  Capabilities: pvolume
  Playback channels: Front Left - Front Right
  Limits: Playback 0 - 100
  Mono:
  Front Left: Playback 67 [67%]
  Front Right: Playback 67 [67%]
-rw-r--r-- 1 root root 840 Nov 21 11:28 /var/lib/mpd/alsaequal.bin
-rw-rw-r-- 1 root mpd 840 Nov 21 11:28 /var/lib/mpd/alsaequal.bin
```

The first `ls -l` shows `root root`. After `chgrp` and `chmod`, the second `ls -l` shows group `mpd` and mode `rw-rw-r--`.

## 5. Install CYP

```bash
apt install -y nodejs npm git
useradd --system --home /opt/cyp --shell /usr/sbin/nologin --groups mpd cyp
git clone https://github.com/makserge/cyp.git /opt/cyp
chown -R cyp:cyp /opt/cyp
cd /opt/cyp
sudo -u cyp npm i
chown mpd:mpd /var/lib/mpd/music
chmod g+w /var/lib/mpd/music
chmod g+s /var/lib/mpd/music
test -w /var/lib/mpd/music && echo writable
sudo -u cyp MPD_HOST=localhost MPD_PORT=6600 PORT=8080 node .
```

Open `http://<IP_ADDRESS>:8080`. Stop with `Ctrl+C`.

## 6. Run CYP as a service

```bash
cat > /etc/systemd/system/cyp.service << 'EOF'
[Unit]
Description=CYP - Control Your Player (MPD web client)
After=network-online.target mpd.service
Wants=network-online.target

[Service]
User=cyp
Group=cyp
WorkingDirectory=/opt/cyp
Environment=MPD_HOST=localhost
Environment=MPD_PORT=6600
Environment=PORT=8080
ExecStart=/usr/bin/node .
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now cyp
systemctl status cyp
```

### 6.1 CYP App sync destination

CYP's App sync copies files into the folder saved in `/opt/cyp/fetch.json`. An existing install keeps the saved folder, so the default in the code does not change it. Set the folder inside the MPD library:

```bash
mkdir -p /var/lib/mpd/music/income
chown mpd:mpd /var/lib/mpd/music/income
chmod 2775 /var/lib/mpd/music/income
sed -i 's|"dir": "/srv/share/mpd/music/income"|"dir": "/var/lib/mpd/music/income"|' /opt/cyp/fetch.json
systemctl restart cyp
grep '"dir"' /opt/cyp/fetch.json
```

Expected output:

```
  "dir": "/var/lib/mpd/music/income",
```

After each sync, make the new files visible to MPD:

```bash
mpc update
mpc ls income
```

Keep `"rsgain": false` in `fetch.json` unless `rsgain` is installed. With `"rsgain": true` and no `rsgain` program, the sync fails with `spawn rsgain ENOENT`. To use it, run `apt install -y rsgain` and restart cyp.

The target folder must be inside `/var/lib/mpd/music`. CYP refuses symbolic links in the target path, so do not link the folder from elsewhere.

### 6.2 CYP shutdown button

CYP's shutdown button runs `sudo /usr/sbin/shutdown -h now` as the `cyp` user. Allow only that command, without a password:

```bash
apt install -y sudo
cat > /etc/sudoers.d/cyp-shutdown << 'EOF'
cyp ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now
EOF
chmod 440 /etc/sudoers.d/cyp-shutdown
visudo -cf /etc/sudoers.d/cyp-shutdown
sudo -u cyp sudo -n -l
```

Expected output:

```
/etc/sudoers.d/cyp-shutdown: parsed OK
...
User cyp may run the following commands on ...:
    (root) NOPASSWD: /usr/sbin/shutdown -h now
```

After a shutdown, power the Pi back on by reconnecting the 12 V supply or pressing the power button. Do not run the shutdown command by hand to test it.

## 7. USB auto-mount and auto-sync

### 7.1 Sync script

```bash
cat > /usr/local/bin/usb-music-sync << 'EOF'
#!/bin/bash
set -u

DEV="/dev/$1"
MNT="/mnt/usb"
DST="/var/lib/mpd/music/usb"
LOG="/var/log/usb-music-sync.log"

exec >>"$LOG" 2>&1
echo "=== $(date '+%F %T') device $DEV ==="

sleep 3

mkdir -p "$MNT" "$DST"

if ! mount -o ro,noatime "$DEV" "$MNT"; then
    echo "mount failed"
    exit 1
fi

rsync -rt --delete --exclude="._*" --exclude=".DS_Store" --no-perms --no-owner --no-group "$MNT"/ "$DST"/
RC=$?

umount "$MNT"
chown -R mpd:mpd "$DST"
chmod -R u=rwX,go=rX "$DST"

mpc -q update usb

echo "sync finished (rsync exit $RC)"
exit $RC
EOF

chmod 755 /usr/local/bin/usb-music-sync
```

### 7.2 systemd service

```bash
cat > /etc/systemd/system/usb-music-sync@.service << 'EOF'
[Unit]
Description=Sync USB music drive to MPD (%i)
After=mpd.service
Wants=mpd.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/usb-music-sync %i
TimeoutStartSec=0
EOF
```

### 7.3 udev rule

```bash
cat > /etc/udev/rules.d/99-usb-music.rules << 'EOF'
ACTION=="add", SUBSYSTEM=="block", KERNEL=="sd[a-z][0-9]*", ENV{ID_BUS}=="usb", TAG+="systemd", ENV{SYSTEMD_WANTS}+="usb-music-sync@%k.service"
EOF

udevadm control --reload-rules
systemctl daemon-reload
```

Plug in the USB drive, then check:

```bash
tail -f /var/log/usb-music-sync.log
mpc ls usb
```

## 8. Samba shares (no password)

Guests can read and write the `music` and `playlists` shares. The `usb` folder appears inside it. No Samba user or password is needed. Guests are mapped to the `mpd` user, not `nobody`. Use on a trusted network only.

The script below sets ownership of the music directory, replaces the default `/etc/samba/smb.conf` with a minimal config (the original is saved as `smb.conf.orig`), and restarts Samba. The script deletes itself after running.

```bash
cat > /usr/local/bin/setup-samba-shares << 'EOF'
#!/bin/bash
set -eu

CONF="/etc/samba/smb.conf"
MUSIC="/var/lib/mpd/music"
PLAYLISTS="/var/lib/mpd/playlists"

# Music directory: owned by mpd, group mpd, setgid, group-writable
mkdir -p "$MUSIC/usb"
chown mpd:mpd "$MUSIC"
chmod 2775 "$MUSIC"

# Playlists directory: same ownership rules
mkdir -p "$PLAYLISTS"
chown mpd:mpd "$PLAYLISTS"
chmod 2775 "$PLAYLISTS"
chmod -R g+rwX "$PLAYLISTS"

# Back up the original config once
[ -f "$CONF.orig" ] || cp "$CONF" "$CONF.orig"

cat > "$CONF" << 'SMB'
[global]
   workgroup = WORKGROUP
   veto files = /._*/.DS_Store/
   delete veto files = yes
   server string = %h music player
   server role = standalone server
   security = user
   map to guest = Bad User
   guest account = mpd
   log file = /var/log/samba/log.%m
   max log size = 1000
   load printers = no
   printing = bsd
   printcap name = /dev/null
   disable spoolss = yes

[music]
   path = /var/lib/mpd/music
   guest ok = yes
   read only = no
   force user = mpd
   force group = mpd
   create mask = 0664
   directory mask = 2775

[playlists]
   path = /var/lib/mpd/playlists
   guest ok = yes
   read only = no
   force user = mpd
   force group = mpd
   create mask = 0664
   directory mask = 2775

SMB

testparm -s >/dev/null
systemctl enable --now smbd nmbd
systemctl restart smbd nmbd
echo "Samba shares configured"
EOF

chmod 755 /usr/local/bin/setup-samba-shares
/usr/local/bin/setup-samba-shares
rm -f /usr/local/bin/setup-samba-shares
```

Check from the Pi:

```bash
testparm -s 2>/dev/null | grep '^\['
```

Connect from a PC: `\\<IP_ADDRESS>\music` or `\\<IP_ADDRESS>\playlists`. USB music is in the `usb` folder inside it.

If Windows still asks for a login, clear cached credentials with `net use * /delete`, or connect as user `guest` with an empty password.

The `usb` folder is mirrored from the USB drive with `rsync --delete`. Files written to `usb` (or to the `usb` folder inside `music`) are removed on the next sync. The USB drive itself is mounted read-only and is never changed.

After adding files through Samba, rescan MPD: `mpc update`

## 9. Use the player

- Open `http://<IP_ADDRESS>:8080` or `http://<hostname>.local:8080`.
- USB music is under the `usb` folder.
- Rescan after manual file changes: `mpc update`

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No sound | `speaker-test -D hw:CARD=AUDIO,DEV=0 -c 2`. Check card name with `aplay -L` and `mpd.conf`. |
| "Failed to open ALSA device" | Stop other players, then `systemctl restart mpd`. |
| Hum from amp | Connect all grounds together. |
| DAC not detected or cutting out | Use a data + power USB-C cable. DC-DC must be 3 A or more. See the TODO below. |
| CYP cannot reach MPD | `systemctl status mpd`. Check `bind_to_address` and `MPD_HOST`/`MPD_PORT`. |
| CYP "cannot write" during sync | `chmod g+w /var/lib/mpd/music`. Check `id cyp` shows `mpd`. |
| USB sync fails | `tail -n 50 /var/log/usb-music-sync.log`. Run `lsblk` for the partition name. |
| Wrong playlist plays (e.g. `._radio`) | macOS metadata files (`._*`). Run `find /var/lib/mpd -name '._*' -delete`, then `mpc update`. The sync and Samba settings already exclude them. |
| Files missing in MPD | `mpc update usb`. Check `/var/lib/mpd/music/usb`. |
| `Error: folder does not exist: /srv/share/mpd/music/income` | Old App sync folder saved in `fetch.json`. Set `"dir"` to `/var/lib/mpd/music/income` (section 6.1) and restart CYP. |
| `Failed to decode ... Permission denied` | Files copied in by hand have restrictive modes. Run `chmod -R g+rwX,o+rX /var/lib/mpd/music` and `find /var/lib/mpd/music -type d -exec chmod g+s {} +`, then `mpc update`. |
| EQ page: "settings could not be saved (EACCES)" | `/opt/cyp` is not owned by `cyp`, so it can't write a temporary file next to `eq.json`. Run `chown -R cyp:cyp /opt/cyp`, then `systemctl restart cyp`. |
| `Error: rsgain failed: spawn rsgain ENOENT` | `rsgain` is enabled in `fetch.json` but not installed. Run `sed -i 's/"rsgain": true/"rsgain": false/' /opt/cyp/fetch.json` and `systemctl restart cyp`, or install it with `apt install -y rsgain`. |
| Host name rejected by CYP | Add it to `ALLOWED_HOSTS` in the cyp service and restart. |
| EQ page: `ALSA device "equal" is not available` | Do step 4: install `libasound2-plugin-equal`, create `/etc/asound.conf`, then `systemctl restart mpd cyp`. |
| Samba `music` share not writable | Check `ls -ld /var/lib/mpd/music` shows `drwxrwsr-x mpd mpd`, and `testparm -s` shows `guest account = mpd` and `force user = mpd`. If not, run `chown mpd:mpd /var/lib/mpd/music && chmod 2775 /var/lib/mpd/music`. |
| Samba asks for a password | Check `map to guest = Bad User` is in `[global]` and `guest ok = yes` is in the share. Then `systemctl restart smbd`. |
| Windows cannot connect as guest | Run in PowerShell as admin: `Set-SmbClientConfiguration -EnableInsecureGuestLogons $true -Force`. Then reconnect. |

## Security

- Change the root password (step 2).
- CYP has no login. Run it on a trusted network only. Do not expose port 8080.
- Samba shares allow guest access without a password and `music` is writable. Run on a trusted network only. Do not expose ports 139 and 445.
- Keep `bind_to_address "localhost"` unless other devices need MPD directly.

## TODO: Verify USB-C port role before connecting the DAC

Status: not yet verified.

```bash
dmesg | grep -i -E "otg|typec|usb_role|dwc"
ls /sys/class/typec/ 2>/dev/null
cat /sys/class/usb_role/*/role 2>/dev/null
```

Measure:

1. Power off. Connect only the DC-DC 5 V output to the USB-C cable. Keep the NanoPi and DAC disconnected.
2. Power on. Measure VBUS on the cable with a multimeter.
3. Connect the NanoPi. Measure VBUS again.

Result:

- VBUS stays about 5 V with the NanoPi connected, or it stays 0 V with no load: connect the DAC to the shared link.
- VBUS rises or changes when the NanoPi is connected: power the USB audio card from the DC-DC converter directly, with a data-only cable with VBUS cut.

## Sources

- [FriendlyELEC NanoPi NEO3 Plus wiki](https://wiki.friendlyelec.com/wiki/index.php/NanoPi_NEO3_Plus)
- [makserge/cyp](https://github.com/makserge/cyp), forked from [ondras/cyp](https://github.com/ondras/cyp)
- [Music Player Daemon](https://www.musicpd.org/)
