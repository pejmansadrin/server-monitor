# Server Monitor

## آزمایش روی لینوکس

این دستور را روی سرور اجرا کنید. به Bash و curl نیاز دارد.

```bash
(tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSL 'https://raw.githubusercontent.com/pejmansadrin/server-monitor/bede1e99a6d0e3e348c1176486e11c8696dfd48b/server-report.sh' -o "$tmp" && bash "$tmp")
```

خروجی یک گزارش JSON شامل نام سرور، زمان UTC، مصرف CPU و RAM و فضای مصرف‌شدهٔ پارتیشن ریشه است. نسخهٔ فعلی گزارش را در ترمینال نمایش می‌دهد. ارسال به Supabase و تلگرام در مرحله‌های بعد اضافه می‌شود.
