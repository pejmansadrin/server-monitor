#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

usage='Usage: bash server-report.sh [--menu | --link | --push | --watch | --cgi]'
mode=${1:-}
if [[ $# -eq 0 && -n ${GATEWAY_INTERFACE:-} ]]; then
    mode=--cgi
fi
[[ $# -le 1 ]] || fail "$usage"
case "$mode" in
    --help) printf '%s\n' "$usage"; exit 0 ;;
    ''|--menu|--link|--push|--watch|--cgi) ;;
    *) fail "$usage" ;;
esac

if [[ $mode == --cgi ]]; then
    expected=''
    if [[ -n ${MONITOR_PULL_TOKEN_FILE:-} ]]; then
        expected=$(cat -- "$MONITOR_PULL_TOKEN_FILE" 2>/dev/null) || expected=''
    fi
    if [[ ${REQUEST_METHOD:-} != GET ]]; then
        printf 'Status: 405 Method Not Allowed\r\nAllow: GET\r\n\r\n'
        exit 0
    fi
    if [[ ! $expected =~ ^[a-f0-9]{64}$ || ${HTTP_AUTHORIZATION:-} != "Bearer $expected" ]]; then
        printf 'Status: 401 Unauthorized\r\nCache-Control: no-store\r\n\r\n'
        exit 0
    fi
fi

read_cpu() {
    local label user nice system idle iowait irq softirq steal remainder
    read -r label user nice system idle iowait irq softirq steal remainder < /proc/stat
    [[ $label == cpu ]] || return 1
    printf '%d %d\n' "$((user + nice + system + idle + iowait + irq + softirq + steal))" "$((idle + iowait))"
}

collect_report() {
    [[ -r /proc/stat && -r /proc/meminfo ]] || fail 'Linux CPU and memory counters are required.'

    before=$(read_cpu) || fail 'Unable to read CPU counters.'
    read -r total_before idle_before <<< "$before"
    sleep 1
    after=$(read_cpu) || fail 'Unable to read CPU counters.'
    read -r total_after idle_after <<< "$after"

    cpu=$(awk -v total="$((total_after - total_before))" -v idle="$((idle_after - idle_before))" 'BEGIN {
        if (total <= 0) exit 1
        idle = idle < 0 ? 0 : (idle > total ? total : idle)
        printf "%.2f", 100 * (total - idle) / total
    }') || fail 'Unable to calculate CPU usage.'

    memory=$(awk '
        $1 == "MemTotal:" { total = $2 }
        $1 == "MemAvailable:" { available = $2; found = 1 }
        END {
            if (!found || total <= 0 || available > total) exit 1
            printf "%.2f", 100 * (total - available) / total
        }
    ' /proc/meminfo) || fail 'Unable to calculate memory usage.'

    disk=$(df -P / | awk 'NR == 2 && $5 ~ /^[0-9]+%$/ {
        sub(/%$/, "", $5)
        print $5
    }') || fail 'Unable to read root filesystem usage.'
    [[ -n $disk ]] || fail 'Unable to calculate root filesystem usage.'

    server_name=$(uname -n)
    # Keep the hostname safe to include as a JSON string.
    server_name=${server_name//[^a-zA-Z0-9._-]/_}
    observed_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
    printf '{"server_name":"%s","observed_at":"%s","cpu_percent":%s,"memory_percent":%s,"root_disk_percent":%s}\n' \
        "$server_name" "$observed_at" "$cpu" "$memory" "$disk"
}

push_report() {
    local report
    report=$(collect_report) || return 1
    # Feed the authorization header over stdin so the token is absent from argv.
    printf 'header = "Authorization: Bearer %s"\n' "$token" |
        curl -q --config - --silent --show-error --fail --max-time 15 \
            --request POST --header 'Content-Type: application/json' \
            --data-binary "$report" "$endpoint"
}

config=${XDG_CONFIG_HOME:-${HOME:-/nonexistent}/.config}/server-monitor
token_file=${MONITOR_PUSH_TOKEN_FILE:-$config/push.token}
api=https://vzjcengssfgbqreginyc.supabase.co/functions/v1
endpoint=${MONITOR_ENDPOINT:-$api/server-monitor}

load_key() {
    if [[ ! -r $token_file ]]; then
        printf 'Create an invitation first (option 1).\n' >&2
        return 1
    fi
    token=$(cat -- "$token_file") || return 1
    [[ $token =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid server key.'
    [[ $endpoint == https://* ]] || fail 'MONITOR_ENDPOINT must use HTTPS.'
}

manage() {
    load_key || return 1
    printf 'header = "Authorization: Bearer %s"\n' "$token" |
        curl -q --config - --silent --show-error --fail --max-time 25 \
            --request POST "$api/telegram-monitor/$1"
}

invite() {
    local label
    if [[ ! -e $token_file ]]; then
        command -v openssl >/dev/null || fail 'Install OpenSSL to create the server key.'
        mkdir -p -- "$config" || return 1
        (set -o noclobber; openssl rand -hex 32 > "$token_file") || return 1
    fi
    label=$(uname -n)
    label=${label//[^a-zA-Z0-9._-]/_}
    manage "invite?label=${label:0:64}" || return 1
    push_report >/dev/null || printf 'The invitation is valid. First report failed. Retry with option 4.\n' >&2
}

remove_member() {
    local chat confirm
    manage members || return 1
    printf '\n'
    read -rp 'Telegram ID to remove (Enter cancels): ' chat || return 1
    [[ -n $chat ]] || return 0
    [[ $chat =~ ^[1-9][0-9]{0,15}$ ]] || { printf 'Invalid ID.\n'; return 1; }
    read -rp "Remove $chat from this server? [y/N] " confirm || return 1
    if [[ $confirm == y || $confirm == Y ]]; then
        manage "remove?chat=$chat"
    fi
}

configure_service() {
    local unit=server-monitor-agent.service
    local units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
    local target=$units/$unit
    if ! systemctl --user show-environment >/dev/null 2>&1; then
        printf 'User systemd is unavailable. Use --watch in a persistent terminal.\n'
        return 1
    fi
    if [[ -e $target ]] && ! grep -Fxq '# Managed by Server Monitor' "$target"; then
        printf 'Another service uses this name.\n'
        return 1
    fi
    if [[ $1 == stop ]]; then
        systemctl --user disable --now "$unit"
        return
    fi
    load_key || return 1
    if [[ $config != "$HOME/.config/server-monitor" || $token_file != "$config/push.token" || $endpoint != "$api/server-monitor" ]]; then
        printf 'Use --watch for custom configurations.\n'
        return 1
    fi
    mkdir -p -- "$units" || return 1
    local work
    work=$(mktemp -d "$config/.sender.XXXXXX") || return 1
    install -m 700 -- "$0" "$work/agent.sh" || return 1
    cat > "$work/service" <<'UNIT' || return 1
# Managed by Server Monitor
[Unit]
Description=Server Monitor periodic reports

[Service]
ExecStart=/bin/bash %h/.config/server-monitor/agent.sh --watch
Restart=on-failure
RestartSec=30
NoNewPrivileges=true
StandardOutput=null

[Install]
WantedBy=default.target
UNIT
    mv -f -- "$work/agent.sh" "$config/agent.sh" || return 1
    mv -f -- "$work/service" "$target" || return 1
    rmdir -- "$work"
    systemctl --user daemon-reload && systemctl --user enable "$unit" &&
        systemctl --user restart "$unit" && systemctl --user is-active "$unit"
}

menu() {
    local choice state
    while true; do
        state=$(systemctl --user is-active server-monitor-agent.service 2>/dev/null) || state=off
        if [[ -t 1 ]]; then printf '\033[2J\033[H\033[1;36m'; fi
        printf '\n  SERVER MONITOR  |  %s  |  Sender: %s\n' "$(uname -n)" "$state"
        if [[ -t 1 ]]; then printf '\033[0m'; fi
        printf '%s\n' '  ───────────────────────────────────────────' \
            '  1   Invite a user       QR + Telegram link' \
            '  2   List members' \
            '  3   Remove a member' \
            '  4   Send a report now' \
            '  5   Start background reports (60s)' \
            '  6   Stop background reports' \
            '  7   Show local metrics' \
            '  0   Exit'
        read -rp '  > ' choice || return 0
        case "$choice" in
            1) invite || printf 'Invitation failed. Check the network and retry.\n' ;;
            2) manage members || true ;;
            3) remove_member || true ;;
            4) load_key && push_report || printf 'Report failed.\n' ;;
            5) configure_service start || printf 'Could not start sender.\n' ;;
            6) configure_service stop || printf 'Could not stop sender.\n' ;;
            7) collect_report ;;
            0) return 0 ;;
            *) printf 'Choose 0 to 7.\n' ;;
        esac
        printf '\n'
        read -rp 'Press Enter to return... ' _ || return 0
    done
}

case "$mode" in
    '') collect_report ;;
    --menu) menu ;;
    --link) invite ;;
    --cgi)
        if report=$(collect_report); then
            printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$report"
        else
            printf 'Status: 503 Service Unavailable\r\nCache-Control: no-store\r\n\r\n'
        fi
        ;;
    --push|--watch)
        load_key
        if [[ $mode == --push ]]; then
            push_report
        else
            interval=${MONITOR_INTERVAL:-60}
            [[ $interval =~ ^[1-9][0-9]{0,4}$ ]] && (( interval >= 15 )) ||
                fail 'MONITOR_INTERVAL must be between 15 and 99999 seconds.'
            while true; do
                push_report || printf 'Report failed. Retrying after %s seconds.\n' "$interval" >&2
                sleep "$interval"
            done
        fi
        ;;
esac
