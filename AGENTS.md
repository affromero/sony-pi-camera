# Working on Sony Pi Camera

Keep the README brief. Use a diagram for the access and capture paths, and
put installation and troubleshooting commands in `SETUP.md`.

Read the architecture and hardware notes in [README.md](README.md). The tested configuration is a Sony α7 III with a Sigma 35mm F1.2 DG DN Art. Record the body, firmware, lens and shooting mode when reporting camera behavior.

- `camera/camera.py` serves the dashboard and serializes USB operations with a process-wide lock. Route USB commands through the Rust backend in `camera/rust-preview`. Check the camera's readback when adding controls.
- `camera/camera.js`, `camera/camera.html` and `camera/camera.css` implement the browser controls. The magnifier overview uses the last full frame and the viewport reported by the body.
- The camera service starts on demand and stops when idle. Keep nothing in memory that has to survive, and keep its start fast. `camera/gallery/images.py` holds the Pillow code and is loaded on first use.
- `camera/gallery/sync.py` fills the gallery of a companion host. A photo deleted on the Pi has to disappear there too.
- `camera/transfer.py` handles optional FTPS uploads. Both services use `~/camera-photos`. The gallery's Delete action removes the Pi copy.
- Keep access keys, passwords, camera photos and generated private keys out of Git, examples and logs. Preserve the dashboard's token, host and origin checks.
- Run `./scripts/setup.sh` to install development dependencies and Git hooks.
  Use `uv run --frozen python` for manual Python commands. Run the hooks and
  camera tests before handing over changes. The setup guide lists the commands.
- Mock the USB boundary in automated tests. Verify behavior on hardware when possible and identify anything checked only with a mock. Update the README and [glossary](GLOSSARY.md) when a feature changes setup or terminology.
