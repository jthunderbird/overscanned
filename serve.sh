#!/usr/bin/env bash
# One-command LAN server for Overscanned, with Docker or Podman.
#
#   ./serve.sh            build + (re)start the container
#   ./serve.sh stop       stop and remove it (saves are kept in the overscanned-data volume)
#   ./serve.sh logs       follow its logs
#   ./serve.sh pair       pair a Bluetooth controller with this machine (it then works on every
#                         device that opens the page, no pairing needed there)
#
# Ports default to 35080 (http) / 35443 (https), away from the usual container ports
# (2375-2377, 5000, 8000, 8080, 8443, 9000, 9090, 9443). Override with HTTP_PORT / HTTPS_PORT.
# If a port is busy the next free one is used. Put your own ROMs in ./roms (or point ROMS_DIR elsewhere).
set -euo pipefail
cd "$(dirname "$0")"

NAME=overscanned
IMAGE=overscanned:latest

pair_controller() {
  if ! command -v bluetoothctl >/dev/null 2>&1; then
    echo "bluetoothctl not found. Install BlueZ first (Debian/Ubuntu: sudo apt install bluez; Fedora: sudo dnf install bluez)." >&2
    exit 1
  fi
  if ! bluetoothctl show 2>/dev/null | grep -q '^Controller'; then
    echo "No Bluetooth adapter found on this machine (plug in a USB Bluetooth dongle, then: sudo systemctl start bluetooth)." >&2
    exit 1
  fi
  bluetoothctl power on >/dev/null
  bluetoothctl agent NoInputNoOutput >/dev/null 2>&1 || true
  bluetoothctl default-agent >/dev/null 2>&1 || true
  echo "Put the controller in pairing mode now, e.g.:"
  echo "  Xbox: hold the pair button on top until the logo flashes fast"
  echo "  PlayStation: hold Share/Create + PS until the light bar flashes"
  echo "  Switch Pro: hold the sync button on top;  8BitDo: see its manual (X-input mode is the most compatible)"
  echo "Scanning for 20 seconds..."
  bluetoothctl --timeout 20 scan on >/dev/null 2>&1 || true
  mapfile -t devices < <(bluetoothctl devices | awk '$1 == "Device" {print $2}')
  if [[ ${#devices[@]} -eq 0 ]]; then echo "No Bluetooth devices found. Try again with the controller in pairing mode." >&2; exit 1; fi
  local i=0 mac info name icon mark list=()
  for mac in "${devices[@]}"; do
    info=$(bluetoothctl info "$mac" 2>/dev/null)
    name=$(sed -n 's/^\s*Name: //p' <<<"$info"); icon=$(sed -n 's/^\s*Icon: //p' <<<"$info")
    mark=""; [[ "$icon" == input-gaming ]] && mark=" [controller]"
    grep -q 'Paired: yes' <<<"$info" && mark="$mark [paired]"
    i=$((i + 1)); list+=("$mac")
    echo "  $i) ${name:-unknown} ($mac)$mark"
  done
  read -rp "Number of the controller to pair: " choice
  [[ "$choice" =~ ^[0-9]+$ && "$choice" -ge 1 && "$choice" -le ${#list[@]} ]] || { echo "No device chosen." >&2; exit 1; }
  mac=${list[$((choice - 1))]}
  bluetoothctl pair "$mac" || true
  bluetoothctl trust "$mac"
  bluetoothctl connect "$mac"
  sleep 2
  if ls /dev/input/js* >/dev/null 2>&1; then
    echo "Connected. Joystick devices: $(ls /dev/input/js* | tr '\n' ' ')"
    echo "Open the page on any device: the controller shows up as a host controller."
  else
    echo "Paired, but no /dev/input/js* device appeared yet. Check: lsmod | grep joydev (sudo modprobe joydev)." >&2
    echo "Xbox controllers on older kernels may also need: echo 1 | sudo tee /sys/module/bluetooth/parameters/disable_ertm" >&2
  fi
}

[[ "${1:-}" == pair ]] && { pair_controller; exit 0; }

if [[ -n "${ENGINE:-}" ]]; then :
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then ENGINE=docker
elif command -v podman >/dev/null 2>&1; then ENGINE=podman
else echo "Need Docker or Podman installed and running." >&2; exit 1; fi

case "${1:-up}" in
  stop) $ENGINE rm -f "$NAME" >/dev/null 2>&1 && echo "stopped $NAME"; exit 0 ;;
  logs) exec $ENGINE logs -f "$NAME" ;;
  up) ;;
  *) echo "usage: $0 [up|stop|logs|pair]" >&2; exit 2 ;;
esac

port_busy() {
  local p=$1
  if command -v ss >/dev/null 2>&1; then ss -ltnH "sport = :$p" 2>/dev/null | grep -q .
  elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1
  else (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; fi
}
free_port() {
  local p=$1
  while port_busy "$p"; do p=$((p + 1)); done
  echo "$p"
}

lan_ip() {
  if [[ -n "${HOST_IP:-}" ]]; then echo "$HOST_IP"; return; fi
  local ip=""
  if command -v ip >/dev/null 2>&1; then
    ip=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}' | head -n1)
  fi
  if [[ -z "$ip" ]] && command -v ipconfig >/dev/null 2>&1; then  # macOS
    ip=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)
  fi
  [[ -z "$ip" ]] && ip=$(hostname -I 2>/dev/null | awk '{print $1}')
  echo "${ip:-127.0.0.1}"
}

# a running copy of ourselves holds the ports: remove it first so they count as free
$ENGINE rm -f "$NAME" >/dev/null 2>&1 || true

HTTP_PORT=$(free_port "${HTTP_PORT:-35080}")
HTTPS_PORT=$(free_port "${HTTPS_PORT:-35443}")
[[ "$HTTPS_PORT" == "$HTTP_PORT" ]] && HTTPS_PORT=$(free_port $((HTTP_PORT + 1)))
IP=$(lan_ip)
ROMS_DIR=$(cd "${ROMS_DIR:-roms}" 2>/dev/null && pwd || { mkdir -p roms && cd roms && pwd; })

# SELinux hosts (Fedora/RHEL) need the volume relabelled for the container to read it
VOL_OPTS=ro
SELINUX=0
if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce 2>/dev/null)" == "Enforcing" ]]; then VOL_OPTS=ro,Z; SELINUX=1; fi
# ROM_UPLOAD=1 ./serve.sh: "Add to library" in the app writes into the ROM folder, so mount it writable
ROM_UPLOAD=${ROM_UPLOAD:-0}
if [[ "$ROM_UPLOAD" == 1 ]]; then VOL_OPTS=${VOL_OPTS/ro/rw}; fi

# Controllers paired with this machine: the server reads /dev/input/js* (joystick nodes are
# world-readable, char major 13). The directory is shared live, so pads paired later appear too.
PAD_OPTS=()
if [[ -d /dev/input && "${HOST_PADS:-1}" != 0 ]]; then
  PAD_OPTS=(-v /dev/input:/dev/input:ro --device-cgroup-rule='c 13:* rmw')
  # SELinux blocks containers from input devices; never relabel /dev, disable labelling instead
  [[ $SELINUX == 1 ]] && PAD_OPTS+=(--security-opt label=disable)
else
  PAD_OPTS=(-e HOST_PADS=0)
fi

echo "Building $IMAGE with $ENGINE..."
$ENGINE build -q -t "$IMAGE" . >/dev/null

$ENGINE run -d --name "$NAME" --restart unless-stopped \
  -p "$HTTP_PORT:8080" -p "$HTTPS_PORT:8443" \
  -e HOST_IP="$IP" -e HOST_NAME="$(hostname 2>/dev/null || echo localhost)" -e PUBLIC_HTTPS_PORT="$HTTPS_PORT" -e ROM_UPLOAD="$ROM_UPLOAD" \
  -v "$ROMS_DIR:/roms:$VOL_OPTS" -v overscanned-data:/data "${PAD_OPTS[@]}" \
  "$IMAGE" >/dev/null

for _ in $(seq 1 30); do
  curl -fsS --noproxy '*' "http://127.0.0.1:$HTTP_PORT/api/info" >/dev/null 2>&1 && break
  sleep 0.5
done
if ! curl -fsS --noproxy '*' "http://127.0.0.1:$HTTP_PORT/api/info" >/dev/null 2>&1; then
  echo "Container did not come up; logs:" >&2
  $ENGINE logs "$NAME" >&2 || true
  exit 1
fi

ROMS=$(find "$ROMS_DIR" -maxdepth 3 -type f \( -iname '*.sfc' -o -iname '*.smc' -o -iname '*.zip' -o -iname '*.swc' -o -iname '*.fig' \) | wc -l | tr -d ' ')
cat <<EOF

Overscanned is running ($ENGINE, container "$NAME", $ROMS game file(s) in $ROMS_DIR)

  Other devices on your network:  https://$IP:$HTTPS_PORT
      (accept the self-signed certificate once; https is required for controllers + sound)
  This computer:                  http://localhost:$HTTP_PORT

If another device can't connect, open the port in this machine's firewall:
  ufw:       sudo ufw allow $HTTPS_PORT/tcp && sudo ufw allow $HTTP_PORT/tcp
  firewalld: sudo firewall-cmd --add-port=$HTTPS_PORT/tcp --add-port=$HTTP_PORT/tcp --permanent && sudo firewall-cmd --reload
Controllers: pair with the device you play on; the 🎮 Controllers button in the app shows how.
(A controller near this machine can be paired here instead: ./serve.sh pair)
Stop with: ./serve.sh stop
EOF
