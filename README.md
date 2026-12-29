# Sony Pi Camera

[![Latest GitHub release](https://img.shields.io/github/v/release/affromero/sony-pi-camera)](https://github.com/affromero/sony-pi-camera/releases/latest)
[![Checks on main](https://github.com/affromero/sony-pi-camera/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/affromero/sony-pi-camera/actions/workflows/checks.yml)
[![CodeQL](https://github.com/affromero/sony-pi-camera/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/affromero/sony-pi-camera/actions/workflows/codeql.yml)
[![Dead code](https://github.com/affromero/sony-pi-camera/actions/workflows/dead-code.yml/badge.svg?branch=main)](https://github.com/affromero/sony-pi-camera/actions/workflows/dead-code.yml)
[![Gitleaks](https://github.com/affromero/sony-pi-camera/actions/workflows/gitleaks.yml/badge.svg?branch=main)](https://github.com/affromero/sony-pi-camera/actions/workflows/gitleaks.yml)
[![Dependabot](https://img.shields.io/badge/Dependabot-enabled-025E8C?logo=dependabot&logoColor=white)](.github/dependabot.yml)
[![Tested camera: Sony α7 III](https://img.shields.io/badge/tested_camera-Sony_%CE%B17_III-444)](SETUP.md#connect-the-camera)
[![Tested Pi: Raspberry Pi Zero 2 W](https://img.shields.io/badge/tested_Pi-Raspberry_Pi_Zero_2_W-444)](SETUP.md#connect-the-camera)

Turn your high-end camera into a private monitoring system. The Raspberry Pi controls the camera over USB, serves a live preview, and saves full-resolution stills. Run computer vision on a separate Mac or GPU machine of your choice.

Start with the tested Sony α7 III and Raspberry Pi Zero 2 W. [Build the first setup](SETUP.md#first-monitoring-setup)

The admin takes a photo from the live preview. It appears below under **Photos on the Pi**.

![Camera controls above a saved bird-feeder thumbnail in Photos on the Pi](docs/camera-controls-and-gallery.jpg)

Family members can open that same photo in their read-only viewer and download the original.

![Read-only family photo viewer showing a saved bird feeder photo with a download button](docs/family-bird-feeder-photo.jpg)

Example setup for watching a backyard bird feeder and sharing photos with family. The scene and settings are simulated.

Schedule daily captures by fixed time, sunrise/sunset offset, or an exact sun elevation angle using the interactive 3D sky dome. The Pi recalculates daily capture times offline from the camera's GPS coordinates and facing direction, and builds separate daily timelapse streams (`sunrise`, `sunset`, `sun`, and `all`).

![Interactive 3D sun-angle schedule picker converting a sunrise rule to a fixed elevation angle](docs/sun-angle-schedule.gif)

## Why use this?

Keep the lens and image quality of a dedicated camera while a Raspberry Pi handles capture, storage, and remote access.

- **Make a solar-aligned timelapse.** Schedule shots at a consistent sun elevation angle year-round (or convert saved sunrise/sunset offsets in place) and review the assembled daily MP4 streams.
- **Get AI advice before a shot.** Ask a vision model to inspect a preview and suggest settings for a goal like keeping birds sharp in changing light. [Set up AI advice](SETUP.md#optional-ai-advice-before-capture)
- **Capture an event.** Run a detector on a separate machine, watch a bird feeder through the USB preview, and ask the Pi to take a full-resolution still when a bird lands. [Connect a computer vision worker](SETUP.md#connect-a-computer-vision-worker)

## Architecture

The Raspberry Pi controls the Sony camera over USB and stores photos locally (including optional FTPS uploads). The owner uses the browser dashboard to adjust settings, manage sun-angle or fixed schedules, or take a photo. Family viewers reach the live preview, gallery, and daily timelapses through the Sidedoor viewer and read-only HTTPS relay, which can also run on a companion host alongside the photo cache and timelapse builder.

On a shared sign-in page, the two passwords share a limit of ten failed tries in 15 minutes. A [direct tunnel](SETUP.md#direct-tunnel-for-a-shared-viewer) can limit each verified network to five. Passkeys remain available.

The admin can see who is watching the live preview, including local Wi-Fi streams (optionally advertised via Avahi), with an approximate country map for public viewers.

Scheduled captures run on the Pi even when any separate compute or companion host is offline. A daily solar refresh timer updates the schedule service offline from GPS coordinates, and when AI advice is enabled the capture timer can ask a vision model before taking a shot.

```mermaid
flowchart LR
    Family -->|Public HTTPS| Relay[Viewer relay]
    Relay -->|Guest Unix socket| Viewer[Sidedoor viewer]
    WiFi[Wi-Fi viewers] -->|Optional local HTTP| Viewer
    LanName[Avahi LAN name] -. Optional mDNS .-> WiFi
    Owner -->|Admin HTTPS| Viewer
    Viewer -->|Loopback or SSH tunnel| Camera[Private camera service]
    Compute[Computer vision worker] -->|SSH tunnel| Camera
    Solar[Daily solar refresh] --> Schedule[Schedule service]
    Schedule --> Timer[Capture timer]
    Timer --> Camera
    Timer -. Optional preview advice .-> AI[AI provider]
    Camera --> Gallery[Pi gallery]
    FTPS[FTPS transfer] -. Optional upload .-> Gallery
    Gallery -. Optional sync .-> Timelapse[Cache and daily timelapse]
    Timelapse --> Viewer
    Camera --> Worker[Rust camera backend]
    Worker -->|libgphoto2| Sony[USB camera]
```

[Setup and operation](SETUP.md) · [Changelog](CHANGELOG.md) · [Glossary](GLOSSARY.md) · [MIT license](LICENSE)
