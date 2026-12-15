#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

if [[ ${1:-} == --help ]]; then
    printf 'Usage: bash server-report.sh\n'
    exit 0
fi
[[ $# -eq 0 ]] || fail 'Usage: bash server-report.sh'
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

