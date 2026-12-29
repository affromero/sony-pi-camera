# Sony Pi Camera

Control a USB-connected Sony α7 III from a browser on your local network. A Raspberry Pi serves the live preview, camera controls and photo gallery. This setup has been tested with an α7 III running firmware 4.04, a Sigma 35mm F1.2 DG DN Art and a Raspberry Pi Zero 2 W.

## Why this exists

A camera mounted out of reach can be awkward to operate from its rear screen. A Pi beside the camera keeps the USB connection open so a photographer on the same Wi-Fi can check focus, trigger the shutter and review original files from a browser.

## Connect the camera

Power the Pi separately. Connect the camera to the Pi's USB data port using a data cable and, on a Zero, an OTG adapter. Set the camera's USB Connection to **PC Remote**. On the Pi, sign in as the account that will operate the camera and run the following commands.

```sh
sudo apt update
sudo apt install git cargo libgphoto2-dev libimage-exiftool-perl openssl python3-pil python3-astral
git clone https://github.com/affromero/sony-pi-camera.git
cd sony-pi-camera
cargo build --locked --release --manifest-path camera/rust-preview/Cargo.toml
sudo sh camera/install.sh
```

The installer sets up a systemd service under your account. The dashboard starts with the first request and stops after a minute without one, which leaves the Pi's memory free. An inactive service is normal while nobody uses it. To view its status or troubleshoot a busy USB device, use these commands. Close other software holding the camera before you reload the dashboard.

```sh
systemctl status "sony-pi-camera@$USER"
journalctl -u "sony-pi-camera@$USER" -n 30
```

## First monitoring setup

- **Camera.** Sony α7 III, your lens, a stable mount, and a power supply suitable for the planned run time.
- **Pi.** Raspberry Pi Zero 2 W, microSD card, and separate Pi power.
- **USB.** A data cable and an OTG adapter for the Pi Zero's data port. Leave room for the plugs and secure the cable to the mount so a tug does not pull on the camera or Pi connector.

Put the camera somewhere dry with an unobstructed view. Connect it in [PC Remote mode](#connect-the-camera), [open the dashboard](#open-the-dashboard), and take one photo. Open it under **Photos on the Pi** to confirm that capture and storage work.

A printable Pi case is planned. The first design should leave the data, power, and microSD ports accessible and provide cable strain relief. [Pi Zero 2 W mechanical drawing](https://pip.raspberrypi.com/categories/584)

HDMI capture is pending hardware testing. This setup uses USB preview and still capture.

## Connect a computer vision worker

Run the detector on your own computer. The Pi supplies preview JPEGs and saves the original still when the worker requests a capture. Keep the camera API private and open an SSH tunnel from the worker to the Pi.

```sh
ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:8765:127.0.0.1:8765 user@hostname.local
```

In a second terminal on the worker, run this Python 3 example to download one preview. Change the opening command to `python3 - --capture <<'PY'` to also request one still. Enter the camera access key at the prompt.

```sh
python3 - <<'PY'
import getpass
import json
import sys
from pathlib import Path
from urllib.request import Request, urlopen

base = "http://127.0.0.1:8765"
headers = {"X-Camera-Token": getpass.getpass("Camera access key: ")}

with urlopen(Request(base + "/api/preview", headers=headers), timeout=30) as response:
    Path("preview.jpg").write_bytes(response.read())

if "--capture" in sys.argv:
    request = Request(
        base + "/api/capture",
        data=b"{}",
        headers={**headers, "Origin": base, "Content-Type": "application/json"},
    )
    with urlopen(request, timeout=120) as response:
        print(json.load(response)["files"])
PY
```

For a bird feeder, pass each preview to a detector on the worker, then request a still when a bird first enters the area you care about. Start with a low polling rate and add a cooldown between captures. If the camera returns HTTP 409, it is busy with another operation. Back off before polling again. Leave the camera in full-frame view and select a JPEG capture setting for the first test. The capture response lists the files saved on the Pi.

### Python capture gate runner

To run a typed Python predicate or a resident ML model on the companion host (such as a Mac mini) over the SSH tunnel above, use `camera.capture_hook`. All configuration, inputs (`CaptureContext`), and structured outputs (`CaptureDecision`) use frozen `pydantic.dataclasses` models.

Write either a stateless `should_capture(ctx: CaptureContext) -> bool | CaptureDecision` function or a `CaptureGate` class that loads model weights once at startup:

```python
from pathlib import Path
from pydantic import ConfigDict
from pydantic.dataclasses import dataclass
from camera.capture_hook import CaptureContext, CaptureDecision


@dataclass(config=ConfigDict(frozen=True, extra="forbid"))
class DetectorConfig:
    weights: Path
    min_score: float = 0.75


class CaptureGate:
    def __init__(self, config: DetectorConfig) -> None:
        self.min_score = config.min_score
        # Load your model once here using config.weights.

    def should_capture(self, ctx: CaptureContext) -> CaptureDecision:
        assert ctx.preview_bytes is not None
        score = 0.8
        return CaptureDecision(
            capture=score >= self.min_score,
            reason=f"score={score:.2f}",
        )

    def close(self) -> None:
        pass
```

Create a `0600` config file (`capture-hook.json`) pointing to your script, optional typed `gate_config_file`, and `0600` local `camera-token` copy. Keep the upstream on `http://127.0.0.1:8765` (for single-user machines) or forward a private Unix socket (`ssh -N -L ~/.config/sony-pi-camera/camera.sock:127.0.0.1:8765 user@hostname.local` and `"upstream": "unix://~/.config/sony-pi-camera/camera.sock"`):

```json
{
  "script": "bird_gate.py",
  "gate_config_file": "bird_gate_config.json",
  "upstream": "http://127.0.0.1:8765",
  "token_file": "~/.config/sony-pi-camera/camera-token",
  "poll_interval_seconds": 2.0,
  "cooldown_seconds": 15.0,
  "on_error": "skip"
}
```

Test locally without firing the shutter, evaluate once, or keep the model warm in a polling loop:

```sh
uv run python -m camera.capture_hook test --config capture-hook.json --image preview.jpg
uv run python -m camera.capture_hook once --config capture-hook.json
uv run python -m camera.capture_hook watch --config capture-hook.json
```

Set `"include_settings": true` in `capture-hook.json` if your hook needs camera exposure settings (`ctx.settings`) from `/api/advice-input` instead of the faster raw `/api/preview` endpoint.

## Open the dashboard

**On the Mac**, use Terminal to clone a second copy of the project. Replace `user@hostname.local` with the Pi account and hostname you configured. The first SSH command should print the Pi's hostname using your SSH key.

```sh
git clone https://github.com/affromero/sony-pi-camera.git
cd sony-pi-camera
ssh -o BatchMode=yes user@hostname.local hostname
sh camera/open-camera.sh user@hostname.local
```

The helper opens the authenticated dashboard in your browser. With the camera on and connected in PC Remote mode, look for **Connected** and a live image. You can reopen `http://localhost:8765/` in the same browser tab while the tunnel is running.

On a phone or another device on the same LAN, use `https://hostname.local:8766/` with your Pi's actual hostname. Retrieve the public certificate and access key over SSH. Compare the downloaded certificate's SHA-256 fingerprint with the Pi's output before trusting it on your device. Enter the access key on the dashboard. Keep the service on your local network.

```sh
ssh user@hostname.local 'openssl x509 -in ~/.config/sony-pi-camera/camera.crt -noout -fingerprint -sha256'
scp user@hostname.local:.config/sony-pi-camera/camera.crt ./camera.crt
openssl x509 -in camera.crt -noout -fingerprint -sha256
ssh user@hostname.local 'cat ~/.config/sony-pi-camera/camera-token'
```

On iPhone or iPad, transfer the verified public certificate to the device and install its profile. In **Settings → General → About → Certificate Trust Settings**, enable trust for that certificate, then open the Pi's HTTPS address in Safari. [Apple’s certificate trust instructions](https://support.apple.com/en-us/102390)

## USB preview

Rust 1.85 or newer is required to build the backend. Rust handles every USB
operation through libgphoto2. Preview reuses a USB session and releases it
after five idle seconds or before settings, focus or capture opens its own
session. Use the service journal to inspect USB errors.

When the service is stopped or the Pi restarts, a running photo finishes and
the session is closed first. After a long exposure that can take two minutes.
A camera that `lsusb` still lists can refuse every new session. Restarting the
Pi does not help then. Switch the camera off and on, or replug its USB cable.

The live viewer streams Rust camera JPEGs by default. Up to three viewers
share one capture loop, which starts at most ten captures per second. Disable
response buffering on the proxy. The camera controls read the magnification
and framing data with each preview.

## Shooting and reviewing photos

The live view requests one JPEG at a time over USB. When you focus, change a setting, move the magnifier or take a photo, the dashboard holds the last frame and pauses the camera controls. Live view resumes when the operation finishes. Another browser attempting a camera command at the same time receives a busy message.

- On the α7 III, set [Pre-AF](https://helpguide.sony.net/ilc/1720/v1/en/contents/TP0001653128.html) to **Off** to prevent focus hunting in live view. Keep [AF w/ shutter](https://helpguide.sony.net/ilc/1720/v1/en/contents/TP0001629667.html) **On** for tap-to-focus and scheduled captures. The camera body controls both settings.
- Set the lens to AF and the focus area to Flexible Spot. Tap the live preview to move the focus point and autofocus. A green marker indicates the body reported a lock. The browser shutter uses the current focus. Scheduled captures let the camera focus at the shutter when an autofocus mode is selected.
- Choose **Select area to magnify** below the live preview, then drag a box around the detail you want to inspect. On a phone you can also tap its center. The camera uses its supported magnification steps. The orange outline on the overview shows the area it actually displays. Choose **Full frame** to select another area or tap to focus.
- The dashboard polls the battery level, shooting mode and settings, including metering mode, live view display, drive mode, image size, aspect ratio, and color temperature (active when White balance is set to **Choose Color Temperature**). Exposure compensation (physical dial) and APS-C crop are adjustable on the body and displayed read-only in the browser. Aperture choices currently assume the tested Sigma lens.
- Press the shutter in a magnified view to save that framing as a JPEG in the Pi gallery. The camera's full-resolution JPEG is cropped at its native pixel size, so a tighter crop has fewer pixels. The Pi does this itself unless a [companion host](#companion-host-cache-and-daily-timelapse) takes over. Choose a JPEG or RAW + JPEG capture setting for framed shots. At **Full frame**, the shutter downloads the camera files directly.
- Existing SD card folders are unavailable over this body's PC Remote connection. The gallery also picks up photos transferred into the same directory.
- Open a photo to view its full-resolution JPEG frame, or use **Download** to save the untouched camera file. A ribbon on the thumbnail identifies **Sunrise**, **Sunset**, **Sun angle**, or **Fixed time** captures. **Scheduled** marks a timer capture with no single identified rule.
- Select **Sleep preview** to stop the live feed until you select **Resume preview**.

## Share the live camera

The optional Sidedoor viewer has its own hostname and access rules. Use the admin password to view and download photos, change camera settings, delete Pi copies, configure AI advice, and issue viewer invitations. Each invitation works once within 24 hours. The viewer can see the live preview and download the entire Pi gallery, including future captures and uploads. A viewer session lasts 30 days on the browser that accepted it. Use **Show active viewers** to revoke one early. The private Pi dashboard and other projects keep their own access.

Install Node.js 22 or newer on the Pi, with `node` on systemd's PATH. On a Linux ARM64 builder, run `npm ci --prefix camera/sidedoor` and `npm run build --prefix camera/sidedoor`. Include the generated `web/admin-qr.js`, `web/passkey-client.js`, and Linux ARM64 runtime dependencies in the deployment bundle. Run the camera installer, place those runtime dependencies in `/opt/pi-camera/sidedoor/node_modules`, and create the admin in a Bash shell on the Pi. Use a strong, unique password.

```sh
viewer_state="/var/lib/sony-pi-camera-$USER"
sudo install -d -m 700 -o "$USER" "$viewer_state"
read -r -s -p 'Camera admin password: ' viewer_password
printf '\n'
printf '%s\n' "$viewer_password" | STATE_DIRECTORY="$viewer_state" \
  node /opt/pi-camera/sidedoor/web/server.mjs setup
unset viewer_password
```

Replace `camera.example.com` with the viewer's HTTPS hostname.

```sh
printf '%s\n' 'ADMIN_ORIGIN=https://camera-admin.example.com' \
  'VIEWER_ORIGIN=https://camera.example.com' | \
  sudo tee "/etc/sony-pi-viewer-$USER.conf" >/dev/null
sudo chmod 600 "/etc/sony-pi-viewer-$USER.conf"
sudo systemctl enable --now "sony-pi-viewer@$USER.service" "sony-pi-public-viewer@$USER.service"
```

Route the public hostname to `unix:/run/sony-camera-public-$USER/viewer.sock` on the Pi. Set `ADMIN_ORIGIN` and `VIEWER_ORIGIN` to that same HTTPS origin to offer admin password login and viewer invitations on one page. The admin password unlocks controls and AI settings. Invited viewers can open the preview and gallery.

For a separate private admin hostname, set distinct origins and route the admin hostname over LAN or VPN to `/run/sony-camera-$USER/admin.sock`. Preserve the Host header and bypass caching for either setup. The public connector needs access only to the public socket.

Sign in as admin and create a link under **Viewer invitations**. Share the link or its QR code with one recipient. The QR code under **Camera access** opens the admin login page and still requires the password.

After admin sign-in, the shared site opens the same camera controls used on the Pi. Use the menu at the top right to manage invitations and AI advice.

Open the administration menu from the camera controls. Under **Viewer invitations**, choose **Disconnect signed-in viewers** to sign out family and invitation sessions and stop their live previews. Family members can sign in again with their password, and unused invitations still work.

Under **Scheduled captures**, add a time or select **Edit** beside a saved time, then select **Save schedule** to activate it. Select **×** next to a saved time and confirm to delete it. Deleting the last time turns daily captures off. Choose **Use my time zone** to use the browser's time zone. The countdown shows the Pi timer's next run.

Choose **Sun angle**, **Sunrise**, or **Sunset** to capture at a solar event. For **Sun angle**, drag the sun along the 3D sky dome or choose an elevation between -18° and 89° while rising or setting; set **Camera facing** under **Camera location** (default 90° East) to compare the sun's azimuth with the lens view. Existing **Sunrise** and **Sunset** rules include a **Use sun angle** button to convert them in place using their current solar elevation without deleting them. For **Sunrise** or **Sunset**, enter the number of minutes before or after the event. **Preview next time** calculates the next occurrence and solar position without saving or taking a photo. Solar triggers use the schedule's time zone to choose the date, and calculations work offline. The Pi refreshes the upcoming solar times at boot and daily. Days when the sun does not reach a chosen elevation, or missed captures while the Pi was off, are skipped.

Choose **Camera location** to preview tomorrow's 3D sun path, sunrise, sunset and weather before saving. For a saved location, the unified 3D sky dome plots saved solar captures and the next scheduled shot, and lets you drag the sun along the arc to pick an elevation angle directly. The forecast request sends coordinates rounded to two decimal places to [Open-Meteo](https://open-meteo.com/). Weather availability does not affect captures.

Under **Camera location**, use your device's location on HTTPS, search for an address, or open **Pick on the globe** and zoom in to drop a pin. Review the coordinates and select **Save schedule**. You can also enter the coordinates directly.

Address search sends the text you type to the public [Photon](https://github.com/komoot/photon) geocoder. The globe loads its map from [OpenStreetMap](https://www.openstreetmap.org/copyright) when opened. Both services are best effort.

The Pi uses Open-Meteo's free forecast endpoint and caches results in 30-minute windows. The free endpoint has no uptime guarantee. If it cannot return tomorrow's forecast, the card shows **Weather forecast unavailable**. The Pi calculates sunrise and sunset locally and takes scheduled captures independently. [Open-Meteo API and availability](https://open-meteo.com/en/pricing)

**Test now** queues one capture through the same job as the timer, using the saved AI settings. Check **Photos on the Pi** for the result. You can test while daily captures are off.

Open **Live viewers** in the admin menu to see connected previews, their access type, IP address, and connection time. The map shades countries by the number of live previews. IP location is approximate. Local Wi-Fi viewers appear in the list. The Pi keeps these details in memory until the stream closes.

With Cloudflare Tunnel, enable **IP Geolocation** under **Network** for the public domain to supply country codes. The map uses public-domain [Natural Earth country boundaries](https://www.naturalearthdata.com/downloads/110m-cultural-vectors/110m-admin-0-countries/).

The viewer stops streaming when its tab is hidden or after 15 seconds without input. Returning to the tab, moving the pointer, tapping, or pressing a key wakes the preview. Change the timeout under **Preview sleep** in the admin menu. Other viewers pick up the new timeout the next time they open the viewer.

Choose **Sleep preview** to stop streaming in this tab immediately. It stays asleep until you choose **Resume preview**, even if you move the pointer or switch tabs. Other viewers can keep watching.

The rear LCD is controlled on the camera. Enable **Monitor Off** under **Camera Settings2 → DISP Button → Monitor**, then use the camera's DISP button to switch display modes. The α7 III can suspend automatic power save while connected to a computer. [Sony finder and monitor settings](https://helpguide.sony.net/ilc/1720/v1/en/contents/TP0001629732.html) · [Sony power-save guide](https://helpguide.sony.net/ilc/1720/v1/en/contents/TP0001653176.html)

To add a reusable family password, run the viewer's `setup-family` command with the same state directory as the admin setup and supply a separate password on stdin. Restart the viewer afterward. On the shared hostname, enter either password and select **Sign in**. The family password opens the live preview and gallery.

### Direct tunnel for a shared viewer

For a Cloudflare tunnel that connects directly to `guest.sock`, set
`ADMIN_ORIGIN` and `VIEWER_ORIGIN` to the same HTTPS origin. Configure both
passwords first. Run the tunnel and viewer as the same user. Use an absolute
`RUNTIME_DIRECTORY` with mode 0700 and no symlinks. Set `umask 077` and
`CAMERA_CLOUDFLARE_TUNNEL=1` in the viewer launcher. Let the viewer manage
the socket. It refuses to replace an active listener or a regular file.

Leave the setting unset with a relay or a second proxy. Only a direct tunnel
can supply a verified address for the five-attempt network limit. Requests
with missing or ambiguous addresses still count toward the household's ten
failed attempts in 15 minutes. A successful sign-in keeps earlier failures
until they expire. The page shows the wait when the server supplies it.

### Separate family link

For a link that always opens the read-only viewer, set `FAMILY_VIEWER_ORIGIN`
to a separate HTTPS origin in `/etc/sony-pi-viewer-USER.conf`. Set
`FAMILY_DASHBOARD_ORIGIN` to the HTTPS dashboard origin to show a **Back to
Pi dashboard** link. Route the family hostname to
`unix:/run/sony-camera-public-USER/family.sock` and restart both viewer
services. This hostname accepts the camera family password and passkeys
saved on that hostname.

New admin and family sign-ins stay signed in on the same browser for 30 days. Signing out ends the session immediately. The cookie contains a session token.

### Password-free viewer on local Wi-Fi

In the viewer's existing `/etc/sony-pi-viewer-USER.conf`, set `LAN_VIEWER_CIDR` to the Pi's Wi-Fi address and prefix from `ip -4 -br addr show wlan0`. Set `LAN_VIEWER_ORIGIN` to the local URL, using that address or the Pi's local hostname. For example:

```ini
LAN_VIEWER_CIDR=192.168.4.111/22
LAN_VIEWER_ORIGIN=http://192.168.4.111
```

For a friendly name, set `LAN_VIEWER_ORIGIN=http://livecamera.local`. The installer provides a service that advertises the name through Avahi without replacing the Pi's own hostname. Install the Avahi tools and enable the service on the Pi under the account that runs the camera.

```sh
sudo apt install avahi-utils
sudo systemctl enable --now "sony-pi-lan-name@$USER.service"
sudo systemctl restart "sony-pi-viewer@$USER.service"
```

Open the configured URL from the same IPv4 subnet. The listener also accepts its own IPv4 address at the same port.

Anyone on that subnet can see the live preview and saved photos. The local listener carries media over HTTP. Keep this port off public tunnels, reverse proxies and router port forwards. Wi-Fi client isolation can block access even on the same network. Reserve the Pi's IP in DHCP. If it changes, update the configuration and restart the viewer. The public HTTPS viewer keeps its existing sign-in rules.

After signing in with the admin or family password, choose **Save a passkey** to use Touch ID, Face ID, or your device PIN on later visits. Choose **Sign in with a passkey** on the same HTTPS hostname to return in the role you enrolled. Invitation links continue to grant read-only sessions. Keep your password for browsers or devices without your saved passkey.


## Daily photos

The installer provides an optional systemd timer. It starts disabled and defaults to 08:00 in the Pi's timezone. Leave the camera powered on in PC Remote mode. Each run saves a photo in the dashboard gallery using the camera's current settings and framing, including any active magnifier crop.

In the private camera dashboard, open **Scheduled captures**. Choose a
time and zone, add more times if needed, then select **Enable daily
captures** and **Save schedule**. Clear the checkbox and save to pause.
Check the next run on the Pi with:

```sh
systemctl list-timers --all "sony-pi-capture@$USER.timer"
```

The timer skips missed times while the Pi is off. If another camera command is running, the job waits up to one minute for its turn. To take one photo immediately, run `sudo systemctl start "sony-pi-capture@$USER.service"`. Check filenames or errors with `journalctl -u "sony-pi-capture@$USER.service" -n 10`. To stop future shots, run `sudo systemctl disable --now "sony-pi-capture@$USER.timer"`.

### Optional AI advice before capture

The timer can send one JPEG preview and the camera's current exposure and white balance settings to a vision model through Sidedoor. Give it a goal such as “Keep moving subjects sharp and lift dark shadows.” The job logs an assessment and any suggested values the camera reports as writable. Suggestions appear in the systemd journal, and the shutter uses the camera's current settings. Camera controls are available again while the model runs, so a manual change can affect the subsequent shot.

Sign in as admin and open **AI advice for scheduled captures**. Choose an API or CLI provider, select a vision model and describe the photo you want. An API provider uses a saved or newly entered key. A CLI provider uses the login on the Pi. Install its CLI on the Pi, make it available to both camera services, and authenticate as the camera service user before running the test.

Select **Test model** to check that the draft provider, credential and model can return advice for a sample image. The test leaves the camera and saved settings alone. After it passes, select **Analyze a preview before each scheduled shot** and save. Changing the provider, model or key requires another test. Sidedoor encrypts saved API keys on the Pi.

If advice fails, the timer logs the error and takes the photo. Select **Require AI advice before capture** to skip the shot when advice fails.

### Companion host cache and daily timelapse

To offload cropping, thumbnails, photo serving, and video encoding from a Pi Zero 2 W, run the viewer on a faster machine on the same LAN while keeping USB capture and daily timers on the Pi. Forward the Pi's loopback camera API over SSH (`-L 127.0.0.1:8765:127.0.0.1:8765`).

On the Pi, run `sudo systemctl edit "sony-pi-camera@$USER"` and add these lines. The Pi then saves a magnified photo uncropped and keeps its framing in the file name.

```ini
[Service]
Environment=PI_CAMERA_COMPANION=1
```

On the companion host, run `uv sync --frozen` in a checkout of this project. Then run this script every few minutes. `incoming` is an exact copy of the Pi's folder. `photos` is the gallery with magnified photos cropped. A photo deleted on the Pi disappears from both. Start with two empty folders on the same volume, because anything the Pi does not have is removed from them.

```sh
#!/bin/sh
set -eu
rsync -a --delete --exclude='.*' user@hostname.local:camera-photos/ /path/to/incoming/
cd /path/to/sony-pi-camera
.venv/bin/python -m camera.gallery.sync \
  --incoming /path/to/incoming \
  --photos /path/to/photos
```

Then build the cache and the timelapses:

```sh
python3 camera/timelapse.py \
  --photos /path/to/photos \
  --cache /path/to/cache \
  --output /path/to/timelapse
```

`camera/timelapse.py` pre-generates EXIF-oriented 480px thumbnails and 2048px display previews, prunes removed files, and atomically overwrites `sunrise.mp4`, `sunset.mp4`, `sun.mp4`, and `all.mp4` along with `manifest.json` so disk usage stays bounded. Point `camera/sidedoor/web/server.mjs` at `CAMERA_UPSTREAM`, `CAMERA_TOKEN_FILE`, `PHOTO_ARCHIVE_DIR`, `PHOTO_CACHE_DIR`, and `TIMELAPSE_DIR` to serve cached thumbnails, fast display previews, untouched original downloads, and the daily timelapse player below the gallery. Set `PHOTO_SYNC_COMMAND` to the absolute path of the script above. The viewer then runs it after every photo you take or delete, so the gallery follows within seconds.

To enable the **No traffic** and **Flow** toggles on an Apple Silicon companion host (such as a Mac mini with 24 GB+ unified memory), run the offline vehicle-removal and Photo2Panning LTX-2.3 transition builders in a separate non-blocking job so fast photo syncs never stall:

```sh
python3 -m camera.clean.sync \
  --photos /path/to/photos \
  --cache /path/to/cache \
  --output /path/to/timelapse

python3 -m camera.morph.sync \
  --photos /path/to/photos \
  --cache /path/to/cache \
  --output /path/to/timelapse \
  --source-kind raw \
  --pic2panning /path/to/Photo2Panning/.venv/bin/pic2panning

python3 -m camera.morph.sync \
  --photos /path/to/photos \
  --cache /path/to/cache \
  --output /path/to/timelapse \
  --source-kind clean \
  --model-label ltx-2.3+sam3.1 \
  --pic2panning /path/to/Photo2Panning/.venv/bin/pic2panning
```

`camera.clean.sync` runs tiled SAM 3.1 (`unsloth/sam3.1`) vehicle segmentation, reconstructs masked road regions from locally aligned temporal neighbor frames at native resolution, caches masks and clean stills, and writes `<stream>-clean.mp4` plus `clean-manifest.json`. A clean still keeps the 12 neighbors it was made with, so a new photo does not remake older ones. It is made again when one of those photos changes or is deleted, when the settings change, or when it had fewer neighbors than it can get now. `--force` remakes them all. `camera.morph.sync` caches each consecutive photo pair under `<cache>/flow-pairs/` so every new scheduled capture only generates one new transition per stream and writes `<stream>-flow.mp4` / `<stream>-flow-clean.mp4` alongside `flow-manifest.json` / `flow-clean-manifest.json`.

## Optional camera uploads over Wi-Fi

The optional explicit FTPS receiver accepts the configured camera's IPv4 address and writes uploads to the gallery. It permits legacy TLS for older Sony firmware. Use it only on a trusted LAN. Reserve the Pi and camera addresses in DHCP.

Install the receiver dependencies and replace `CAMERA_IPV4` below with the camera's address.

```sh
sudo apt install python3-pyftpdlib python3-openssl
printf '%s\n' CAMERA_IPV4 > ~/.config/sony-pi-camera/transfer-camera-ip
sudo systemctl enable --now "pi-camera-transfer@$USER"
```

Copy the Pi's public `~/.config/sony-pi-camera/transfer-ca.crt` to an SD card as `cacert.pem`. Use slot 1 and select **Network → Import Root Certificate** on the Sony. For the FTP destination, enter the Pi's IPv4 address, port 2121, user `camera`, and the password stored on the Pi in `~/.config/sony-pi-camera/transfer-password`. Enable Secure Protocol, passive transfer and certificate verification. Allow inbound TCP 2121 and 30000 through 30010 from the camera if a LAN firewall is active. Concurrent FTP and USB remote operation depends on camera configuration.

## Architecture

```mermaid
flowchart LR
    browser["Browser"] <-->|"HTTPS 8766 or SSH tunnel to 8765"| api["Camera service"]
    family["Invited viewers"] <-->|"Public HTTPS"| relay["Viewer relay"]
    relay <-->|"Guest Unix socket"| viewer["Private Sidedoor service"]
    owner["Admin browser"] <-->|"Private HTTPS"| viewer
    viewer <-->|"Role-scoped loopback requests"| api
    viewer --- state[("Camera access and encrypted AI settings")]
    timer["Optional daily systemd timer"] -->|"Authenticated local capture request"| api
    timer <-->|"Optional preview and settings"| api
    timer <-->|"Optional vision request through Sidedoor"| model["Configured AI provider"]
    timer --- state
    api -->|"One USB request at a time"| gphoto["gPhoto2"]
    gphoto <-->|"USB PC Remote"| sony["Sony α7 III"]
    gphoto -->|"Captured originals"| photos[("Pi photo library")]
    sony -->|"Optional Wi-Fi FTPS upload"| transfer["Transfer service"]
    transfer --> photos
    photos -->|"Originals"| api
    photos --> exif["ExifTool"]
    exif -->|"Embedded thumbnails"| api
```

The Pi can serve its library while the camera is disconnected. Capturing and live preview require the USB connection. See the [camera glossary](GLOSSARY.md) for the names used in the interface.

## Development

On your development machine, install Git, uv, Node.js 22.13+ (22.x) or 24+, npm, ShellCheck, and Rust with Cargo. The setup script installs the locked Python and JavaScript dependencies and registers the Git hooks. It also installs rustfmt and Clippy if Rust is managed by rustup.

```sh
./scripts/setup.sh
uv run --frozen pre-commit run --all-files
uv run --frozen python -m unittest discover -s tests -v
npm test --prefix camera/sidedoor
```

The dashboard uses `exiftool` for thumbnails and loads Pillow when it has to crop, resize or display a photo. The Pi installer runs services under the OS Python. For local receiver development, `uv sync --frozen --extra ftps` installs pyftpdlib and pyOpenSSL. Update dependencies in `pyproject.toml`, run `uv lock` and commit the updated lockfile.

The tests start the HTTP service on loopback, use a temporary photo library and simulate the USB device. CI checks the lockfile, imports the optional FTPS receiver and runs the tests on Python 3.11 and 3.13. Test changes to capture, focus or magnification on a connected body before reporting hardware support.

The archived Windows utility SonyAlphaUSB provided a reference for the α7 III focus-point coordinates. [gPhoto2](https://github.com/gphoto/gphoto2) · [SonyAlphaUSB](https://github.com/pixeltris/SonyAlphaUSB)

## License

[MIT License](LICENSE) © 2026 Andrés Romero.
