## Download

| Your computer | Download | Then |
| --- | --- | --- |
| **Windows** 10/11 | [Overscanned-{{VERSION}}-windows.exe]({{URL}}/Overscanned-{{VERSION}}-windows.exe) | Double-click it. |
| **Mac** with Apple chip (M1 and later) | [Overscanned-{{VERSION}}-mac-apple-silicon.zip]({{URL}}/Overscanned-{{VERSION}}-mac-apple-silicon.zip) | Unzip, double-click **Overscanned**. |
| **Mac** with Intel chip | [Overscanned-{{VERSION}}-mac-intel.zip]({{URL}}/Overscanned-{{VERSION}}-mac-intel.zip) | Unzip, double-click **Overscanned**. |
| **Linux** (PC) | [overscanned-{{VERSION}}-linux-x64]({{URL}}/overscanned-{{VERSION}}-linux-x64) | `chmod +x` it, then run it. |
| **Linux** (ARM, Raspberry Pi 4/5) | [overscanned-{{VERSION}}-linux-arm64]({{URL}}/overscanned-{{VERSION}}-linux-arm64) | `chmod +x` it, then run it. |

Nothing else to install. Overscanned opens in your web browser (Chrome, Edge, Firefox or Safari).

### First start

1. **Put the program in its own folder** (for example `Documents\Overscanned` or `~/Games/Overscanned`). It
   makes an `Overscanned` folder next to itself for your games and saves.
2. **Start it.** A small window opens with the addresses to play at, and your browser opens the game.
   Keep that window open while you play; close it to stop Overscanned.
3. **Add your games** with **Add to library** in the app, or copy your own SNES game files (`.sfc`, `.smc`
   or `.zip`) into `Overscanned/roms`. Overscanned doesn't include any games.

**Windows says "Windows protected your PC"?** The program isn't signed with a paid certificate yet.
Click **More info**, then **Run anyway**. Windows asks once. If the firewall asks, allow private networks
to play from your phone or TV.

**Mac says Overscanned "cannot be opened" or "Apple could not verify" it?** Click **Done**, open
**System Settings > Privacy & Security**, scroll down and click **Open Anyway** next to Overscanned. The Mac
asks once.

### Play on your phone, tablet or TV

The window lists addresses like `https://192.168.1.20:35443`. Open one in the device's browser while
it's on the same Wi-Fi. The browser warns about the certificate once: choose **Advanced**, then
**Proceed** (Safari: **Show details**, then **visit this website**). Your saves are shared between every
device.

### Other ways to run it

- **Docker** (a home server): `docker run -p 35080:8080 -p 35443:8443 -v ./roms:/roms:ro -v overscanned-data:/data ghcr.io/jthunderbird/overscanned:{{VERSION}}`
  (see the README for adding games from the app and controllers on the server).
- **Node.js 18 or later**: download `overscanned-{{VERSION}}.zip`, unzip, run `npm start` (or `./serve.sh` for Docker or Podman).
