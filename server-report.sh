#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

usage='Usage: bash server-report.sh [--link | --push | --watch | --cgi]'
mode=${1:-}
if [[ $# -eq 0 && -n ${GATEWAY_INTERFACE:-} ]]; then
    mode=--cgi
fi
[[ $# -le 1 ]] || fail "$usage"
case "$mode" in
    --help) printf '%s\n' "$usage"; exit 0 ;;
    ''|--link|--push|--watch|--cgi) ;;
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

collect_report() {
[[ -r /proc/stat && -r /proc/meminfo ]] || fail 'Linux CPU and memory counters are required.'

read_cpu() {
    local label user nice system idle iowait irq softirq steal remainder
    read -r label user nice system idle iowait irq softirq steal remainder < /proc/stat
    [[ $label == cpu ]] || return 1
    printf '%d %d\n' "$((user + nice + system + idle + iowait + irq + softirq + steal))" "$((idle + iowait))"
}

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
        curl --config - --silent --show-error --fail --max-time 15 \
            --request POST --header 'Content-Type: application/json' \
            --data-binary "$report" "$endpoint"
}

case "$mode" in
    '') collect_report ;;
    --link)
        command -v openssl >/dev/null || fail 'OpenSSL is required for Telegram enrollment.'
        config=${XDG_CONFIG_HOME:-$HOME/.config}/server-monitor
        mkdir -p -- "$config"
        token_file=$config/push.token
        pair_file=$config/telegram-pair.code
        if [[ -e $pair_file ]] && (( $(date +%s) - $(stat -c %Y -- "$pair_file") >= 600 )); then
            rm -- "$pair_file"
        fi
        if [[ ! -e $token_file ]]; then
            (set -o noclobber; openssl rand -hex 32 > "$token_file")
        fi
        if [[ ! -e $pair_file ]]; then
            (set -o noclobber; openssl rand -hex 16 > "$pair_file")
        fi
        token=$(cat -- "$token_file")
        code=$(cat -- "$pair_file")
        [[ $token =~ ^[a-f0-9]{64}$ && $code =~ ^[a-f0-9]{32}$ ]] || fail 'Invalid enrollment credentials.'
        label=$(uname -n)
        label=${label//[^a-zA-Z0-9._-]/_}
        push_hash=$(printf '%s' "$token" | sha256sum)
        pair_hash=$(printf '%s' "$code" | sha256sum)
        body=$(printf '{"label":"%s","push_hash":"%s","pair_hash":"%s"}' "${label:0:64}" "${push_hash%% *}" "${pair_hash%% *}")
        curl --silent --show-error --fail --max-time 15 \
            --header 'Content-Type: application/json' --data-binary "$body" \
            'https://vzjcengssfgbqreginyc.supabase.co/functions/v1/telegram-monitor/enroll' >/dev/null
        printf 'Telegram: https://t.me/ali_gate_or_bot?start=%s\n' "$code"
        printf 'Or paste this line into @ali_gate_or_bot: /start %s\n' "$code"
        printf 'This link expires 10 minutes after it was first created.\n'
        ;;
    --cgi)
        if report=$(collect_report); then
            printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$report"
        else
            printf 'Status: 503 Service Unavailable\r\nCache-Control: no-store\r\n\r\n'
        fi
        ;;
    --push|--watch)
        endpoint=${MONITOR_ENDPOINT:-https://vzjcengssfgbqreginyc.supabase.co/functions/v1/server-monitor}
        [[ $endpoint == https://* ]] || fail 'MONITOR_ENDPOINT must use HTTPS.'
        token_file=${MONITOR_PUSH_TOKEN_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/server-monitor/push.token}
        [[ -r $token_file ]] || fail 'Run --link first or set MONITOR_PUSH_TOKEN_FILE.'
        token=$(cat -- "$token_file")
        [[ $token =~ ^[a-f0-9]{64}$ ]] || fail 'Expected a 64-character lowercase hexadecimal token.'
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

