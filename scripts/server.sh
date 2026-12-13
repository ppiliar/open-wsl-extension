# shellcheck shell=bash
# WSL remote server lifecycle script (install/start and stop).
# Usage: bash -s -- <install|stop>
# Expects SCRIPT_ID, SERVER_DATA_FOLDER_NAME, DISTRO_COMMIT, and SERVER_APP_NAME in environment
# (plus DISTRO_VERSION, DISTRO_QUALITY, DISTRO_VSCODIUM_RELEASE, SERVER_DOWNLOAD_URL_TEMPLATE,
# and SERVER_CONNECTION_TOKEN for "install").

# Keep script-internal env vars out of child processes (server, extensions, terminals).
export -n SCRIPT_ID SERVER_DATA_FOLDER_NAME DISTRO_COMMIT SERVER_APP_NAME \
    DISTRO_VERSION DISTRO_QUALITY DISTRO_VSCODIUM_RELEASE \
    SERVER_DOWNLOAD_URL_TEMPLATE SERVER_CONNECTION_TOKEN

umask 077

SERVER_DATA_DIR="$HOME/$SERVER_DATA_FOLDER_NAME"
SERVER_DIR="$SERVER_DATA_DIR/bin/$DISTRO_COMMIT"
SERVER_SCRIPT="$SERVER_DIR/bin/$SERVER_APP_NAME"
SERVER_NODE="$SERVER_DIR/node"
SERVER_LOGFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.log"
SERVER_PIDFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.pid"
SERVER_TOKENFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.token"
SERVER_LOCKFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.lock"

SERVER_OS="linux"
SERVER_ARCH=""
SERVER_PID=""
LISTENING_ON=""
OS_RELEASE_ID=""
ARCH=""
TMP_ARCHIVE=""
TMP_INSTALL_DIR=""

# shellcheck disable=SC2329
cleanup_temp_files() {
    if [[ -n "$TMP_ARCHIVE" ]]; then
        rm -f "$TMP_ARCHIVE"
    fi
    if [[ -n "$TMP_INSTALL_DIR" ]]; then
        rm -rf "$TMP_INSTALL_DIR"
    fi
}
trap cleanup_temp_files EXIT

is_pid_running() {
    local pid="$1"
    [[ -n "$pid" ]] && kill -0 -- "$pid" 2>/dev/null
}

is_pgid_running() {
    local pgid="$1"
    [[ -n "$pgid" ]] && kill -0 -- "-$pgid" 2>/dev/null
}

find_server_pid() {
    local pid=""
    if [[ ! -f "$SERVER_PIDFILE" ]] || ! read -r pid < "$SERVER_PIDFILE"; then
        return 1
    fi
    if [[ -n "$pid" ]] && ps -o args= -p "$pid" 2>/dev/null | grep -Fq -- "$SERVER_DIR" && is_pid_running "$pid"; then
        echo "$pid"
        return 0
    fi
    return 1
}

# Signal the server's isolated process group (when it leads one) or the server PID.
signal_server() {
    local sig="$1"
    local pid="$2"
    local pgid="$3"

    if [[ -n "$pgid" ]]; then
        kill "$sig" -- "-$pgid" 2>/dev/null
    elif [[ -n "$pid" ]]; then
        kill "$sig" -- "$pid" 2>/dev/null
    fi
}

server_still_running() {
    local pid="$1"
    local pgid="$2"

    is_pgid_running "$pgid" || is_pid_running "$pid"
}

stop_existing_server() {
    local pid="$1"
    local pgid=""

    if [[ -z "$pid" ]]; then
        rm -f "$SERVER_PIDFILE" "$SERVER_LOGFILE" "$SERVER_TOKENFILE"
        return 0
    fi

    if is_pgid_running "$pid"; then
        pgid="$pid"
    fi

    signal_server -TERM "$pid" "$pgid"
    for _ in {1..6}; do
        if ! server_still_running "$pid" "$pgid"; then
            break
        fi
        sleep 0.5
    done
    if server_still_running "$pid" "$pgid"; then
        signal_server -KILL "$pid" "$pgid"
    fi

    rm -f "$SERVER_PIDFILE" "$SERVER_LOGFILE" "$SERVER_TOKENFILE"
}

print_install_results_and_exit() {
    local code="$1"
    local err_kind="${2:-}"

    echo "${SCRIPT_ID}: start"
    echo "exitCode==$code=="
    echo "errorKind==$err_kind=="
    echo "listeningOn==$LISTENING_ON=="
    echo "connectionToken==$SERVER_CONNECTION_TOKEN=="
    echo "nodePath==$SERVER_NODE=="
    echo "serverPid==$SERVER_PID=="
    echo "logFile==$SERVER_LOGFILE=="
    echo "osReleaseId==$OS_RELEASE_ID=="
    echo "arch==$ARCH=="
    echo "${SCRIPT_ID}: end"
    exit 0
}

fail_install() {
    echo "$3" >&2
    print_install_results_and_exit "$1" "$2"
}

probe_server_port() {
    local port="$1"
    [[ -n "$port" && -x "$SERVER_NODE" ]] || return 1

    "$SERVER_NODE" -e '
        const net = require("net");
        const s = net.connect(Number(process.argv[1]), "127.0.0.1", () => { s.end(); process.exit(0); });
        s.setTimeout(2000, () => { s.destroy(); process.exit(1); });
        s.on("error", () => process.exit(1));
    ' "$port" >/dev/null 2>&1
}

extract_listening_port() {
    grep -E 'Extension host agent listening on [0-9]+' "$SERVER_LOGFILE" 2>/dev/null \
        | head -n 1 \
        | sed -E 's/.*Extension host agent listening on ([0-9]+).*/\1/'
}

detect_platform() {
    ARCH="$(uname -m)"
    case "$ARCH" in
        x86_64 | amd64)  SERVER_ARCH="x64" ;;
        arm64 | aarch64) SERVER_ARCH="arm64" ;;
        *)
            fail_install 1 "permanent" "Error architecture not supported: $ARCH"
            ;;
    esac

    # https://www.freedesktop.org/software/systemd/man/os-release.html
    OS_RELEASE_ID="$(sed -n 's/^[Ii][Dd]=//p' /etc/os-release /usr/lib/os-release 2>/dev/null | head -n 1 | tr -d '"')"
    OS_RELEASE_ID="${OS_RELEASE_ID:-unknown}"
}

acquire_lock() {
    local timeout_sec="$1"

    if ! mkdir -p "$SERVER_DATA_DIR"; then
        echo "Error creating server data directory $SERVER_DATA_DIR" >&2
        return 1
    fi

    if ! command -v flock >/dev/null 2>&1; then
        echo "Warning: flock not found; continuing without lockfile serialization" >&2
        return 0
    fi

    if ! exec 9>"$SERVER_LOCKFILE"; then
        echo "Error opening server lockfile $SERVER_LOCKFILE" >&2
        return 1
    fi

    if ! flock -w "$timeout_sec" 9; then
        echo "Error acquiring server lockfile $SERVER_LOCKFILE" >&2
        return 2
    fi

    return 0
}

install_server_if_missing() {
    if [[ -x "$SERVER_SCRIPT" ]] && [[ -x "$SERVER_NODE" ]]; then
        echo "Server script already installed in $SERVER_SCRIPT"
        return 0
    fi

    local bin_dir="$SERVER_DATA_DIR/bin"
    local url="$SERVER_DOWNLOAD_URL_TEMPLATE"
    url="${url//\$\{quality\}/$DISTRO_QUALITY}"
    url="${url//\$\{version\}/$DISTRO_VERSION}"
    url="${url//\$\{commit\}/$DISTRO_COMMIT}"
    url="${url//\$\{os\}/$SERVER_OS}"
    url="${url//\$\{arch\}/$SERVER_ARCH}"
    url="${url//\$\{release\}/$DISTRO_VSCODIUM_RELEASE}"

    if [[ -z "$url" || "$url" == *"\${"* ]]; then
        fail_install 1 "permanent" "Error invalid server download URL: $url"
    fi

    if ! mkdir -p "$bin_dir" || ! TMP_ARCHIVE="$(mktemp "$bin_dir/.${DISTRO_COMMIT}.tar.gz.XXXXXX")"; then
        fail_install 1 "permanent" "Error preparing download file in $bin_dir"
    fi

    local download_ok=1
    if command -v curl >/dev/null 2>&1; then
        curl --fail --retry 3 --connect-timeout 15 --speed-time 15 --speed-limit 1024 --location --show-error --silent --output "$TMP_ARCHIVE" -- "$url" || download_ok=0
    elif command -v wget >/dev/null 2>&1; then
        wget --tries=3 --timeout=15 --no-verbose -O "$TMP_ARCHIVE" -- "$url" || download_ok=0
    else
        fail_install 1 "permanent" "Error no tool (curl or wget) to download server binary"
    fi

    if [[ "$download_ok" = "0" ]]; then
        fail_install 2 "transient" "Error downloading server from $url"
    fi

    TMP_INSTALL_DIR="$(mktemp -d "$bin_dir/.${DISTRO_COMMIT}.tmp.XXXXXX")" \
        || fail_install 1 "permanent" "Error creating staging directory in $bin_dir"

    if ! tar --no-same-owner -xf "$TMP_ARCHIVE" --strip-components 1 -C "$TMP_INSTALL_DIR"; then
        fail_install 2 "transient" "Error while extracting server contents"
    fi
    rm -f "$TMP_ARCHIVE"
    TMP_ARCHIVE=""

    if [[ ! -x "$TMP_INSTALL_DIR/bin/$SERVER_APP_NAME" ]] || [[ ! -x "$TMP_INSTALL_DIR/node" ]]; then
        fail_install 1 "permanent" "Error server contents are corrupted or missing node binary"
    fi

    if ! rm -rf -- "$SERVER_DIR" || ! mv -T -- "$TMP_INSTALL_DIR" "$SERVER_DIR"; then
        fail_install 1 "permanent" "Error installing server into $SERVER_DIR"
    fi
    TMP_INSTALL_DIR=""
}

try_reuse_running_server() {
    local existing_pid=""
    local candidate_port=""
    local candidate_token=""

    existing_pid="$(find_server_pid)"
    if [[ -n "$existing_pid" && -f "$SERVER_LOGFILE" && -f "$SERVER_TOKENFILE" ]]; then
        candidate_port="$(extract_listening_port)"
        candidate_token="$(head -n 1 "$SERVER_TOKENFILE" 2>/dev/null)"
        if [[ -n "$candidate_port" && -n "$candidate_token" ]] && probe_server_port "$candidate_port"; then
            SERVER_PID="$existing_pid"
            LISTENING_ON="$candidate_port"
            SERVER_CONNECTION_TOKEN="$candidate_token"
            echo "Reusing healthy WSL server pid=$SERVER_PID port=$LISTENING_ON"
            return 0
        fi
        echo "Existing WSL server (pid=$existing_pid) is unhealthy or incomplete; restarting"
    fi

    stop_existing_server "$existing_pid"
    return 1
}

start_server() {
    if [[ -z "$SERVER_CONNECTION_TOKEN" ]]; then
        fail_install 1 "permanent" "Error missing server connection token"
    fi

    if ! printf '%s\n' "$SERVER_CONNECTION_TOKEN" > "$SERVER_TOKENFILE"; then
        fail_install 1 "permanent" "Error writing server tokenfile $SERVER_TOKENFILE"
    fi

    local start_args=(
        --start-server
        --host=127.0.0.1
        --port=0
        --connection-token-file "$SERVER_TOKENFILE"
        --telemetry-level off
        --use-host-proxy
        --disable-websocket-compression
        --without-browser-env-var
        --enable-remote-auto-shutdown
        --accept-server-license-terms
    )

    # Close FD 9 in the backgrounded server so it does not hold $SERVER_LOCKFILE across restarts.
    if command -v setsid >/dev/null 2>&1; then
        setsid "$SERVER_SCRIPT" "${start_args[@]}" </dev/null >"$SERVER_LOGFILE" 2>&1 9>&- &
    else
        nohup "$SERVER_SCRIPT" "${start_args[@]}" </dev/null >"$SERVER_LOGFILE" 2>&1 9>&- &
    fi

    SERVER_PID=$!
    printf '%s\n' "$SERVER_PID" > "$SERVER_PIDFILE"

    local deadline=$((SECONDS + 20))
    while (( SECONDS < deadline )); do
        if ! is_pid_running "$SERVER_PID"; then
            echo "Error server process $SERVER_PID exited unexpectedly" >&2
            [[ -f "$SERVER_LOGFILE" ]] && tail -n 30 "$SERVER_LOGFILE" >&2
            stop_existing_server "$SERVER_PID"
            print_install_results_and_exit 2 "transient"
        fi

        if [[ -f "$SERVER_LOGFILE" ]]; then
            LISTENING_ON="$(extract_listening_port)"
            if [[ -n "$LISTENING_ON" ]] && probe_server_port "$LISTENING_ON"; then
                return 0
            fi
            LISTENING_ON=""
        fi
        sleep 0.5
    done

    echo "Error server did not start within readiness timeout" >&2
    [[ -f "$SERVER_LOGFILE" ]] && tail -n 30 "$SERVER_LOGFILE" >&2
    stop_existing_server "$SERVER_PID"
    print_install_results_and_exit 2 "transient"
}

cmd_install() {
    detect_platform
    local lock_rc=0
    acquire_lock 60 || lock_rc=$?
    if [[ "$lock_rc" -eq 1 ]]; then
        print_install_results_and_exit 1 "permanent"
    elif [[ "$lock_rc" -ne 0 ]]; then
        print_install_results_and_exit 2 "transient"
    fi
    install_server_if_missing
    if ! try_reuse_running_server; then
        start_server
    fi
    print_install_results_and_exit 0 ""
}

print_stop_results_and_exit() {
    local code="$1"
    local stopped_pid="${2:-}"

    echo "${SCRIPT_ID}: start"
    echo "exitCode==$code=="
    echo "stoppedPid==$stopped_pid=="
    echo "${SCRIPT_ID}: end"
    exit 0
}

cmd_stop() {
    local lock_rc=0
    acquire_lock 20 || lock_rc=$?
    if [[ "$lock_rc" -ne 0 ]]; then
        print_stop_results_and_exit "$lock_rc" ""
    fi

    local stopped_pid=""
    stopped_pid="$(find_server_pid)"
    stop_existing_server "$stopped_pid"

    print_stop_results_and_exit 0 "$stopped_pid"
}

case "${1:-}" in
    install) cmd_install ;;
    stop)    cmd_stop ;;
    *)
        echo "Usage: server.sh <install|stop>" >&2
        exit 1
        ;;
esac
