# Server Monitor

مانیتور سرور لینوکسی با منوی Bash و [ربات تلگرام](https://t.me/ali_gate_or_bot). برای هر نفر یک دعوت جدا بسازید و گزارش چند سرور را با یک حساب ببینید.

## شروع سریع

```bash
(tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -q -fsSL 'https://raw.githubusercontent.com/pejmansadrin/server-monitor/5b5f23254cb939fc2086ee08515f40470cfca8c4/server-report.sh' -o "$tmp" && bash "$tmp" --menu)
```

گزینهٔ **۱** را بزنید و لینک یا QR را باز کنید. در تلگرام **Start** را بزنید. برای دعوت هر نفر دوباره گزینهٔ **۱** را انتخاب کنید. اگر در ربات «آخرین گزارش» را می‌بینید، برای گزارش‌های دوره‌ای گزینهٔ **۵** را فعال کنید.

[راهنمای کاربر، مدیریت اعضا و تنظیمات ربات](USER_GUIDE.md)

## راه‌اندازی مستقل برای مدیر سرویس

دستور بالا به سرویس موجود وصل می‌شود. برای میزبانی مستقل، فایل‌های SQL را به ترتیب `setup.sql`، `telegram-setup.sql`، `self-enrollment.sql` و `members.sql` در پروژهٔ خود اجرا کنید. هر دو تابع داخل `supabase/functions` احراز هویت اختصاصی دارند و با `verify_jwt=false` منتشر می‌شوند. نام ربات و نشانی API را در اسکریپت و تابع تلگرام برای سرویس خود تغییر دهید. توکن ربات را با نام `TELEGRAM_BOT_TOKEN` در Secrets ذخیره کنید و برای دریافت پیام و کلیک دکمه‌ها وب‌هوک را با `/telegram-monitor/register` و توکن اپراتور رکورد `zilber-primary` ثبت کنید.

## خواندن لحظه‌ای از یک سرور HTTPS

اگر از Apache 2.4 با ماژول CGI استفاده می‌کنید، اسکریپت را در `/usr/local/libexec/server-monitor/report.sh` با دسترسی اجرا نصب کنید. یک توکن ۶۴ رقمی هگزادسیمال مستقل با `openssl rand -hex 32` بسازید و در `/etc/server-monitor/pull.token` قرار دهید. فایل فقط برای مدیر و حساب سرویس Apache خواندنی باشد. این تنظیم را داخل VirtualHost مربوط به HTTPS قرار دهید و پس از `apachectl configtest` سرویس را reload کنید.

```apache
ScriptAlias "/monitor/report" "/usr/local/libexec/server-monitor/report.sh"
<Directory "/usr/local/libexec/server-monitor">
    Require all granted
    CGIPassAuth On
    SetEnv MONITOR_PULL_TOKEN_FILE /etc/server-monitor/pull.token
</Directory>
```

یک توکن مستقل سوم برای فراخوانی Edge Function بسازید و هش SHA-256 آن را با `printf '%s' "$operator_token" | sha256sum` بدون خط جدید محاسبه کنید. در SQL Editor آدرس HTTPS قابل‌دسترسی سرور، توکن فایل `pull.token`، هش توکن اپراتور و شناسهٔ سطر را ثبت کنید. از توکن‌های واقعی در GitHub یا چت استفاده نکنید.

```sql
update public.monitor_servers
set pull_url = 'https://YOUR_HOST/monitor/report',
    pull_token = 'PULL_TOKEN',
    operator_token_hash = 'OPERATOR_HASH'
where id = 'SERVER_UUID';
```

برای دریافت گزارش تازه، درخواست GET احراز هویت‌شده به Edge Function بفرستید. تابع آدرس ثبت‌شده را می‌خواند و نتیجه را در `last_pull_report` ذخیره می‌کند.

```bash
read -rsp 'Operator token: ' operator_token; printf '\n'
printf 'header = "Authorization: Bearer %s"\n' "$operator_token" | curl --config - -fsS 'https://vzjcengssfgbqreginyc.supabase.co/functions/v1/server-monitor'
unset operator_token
```

سرور پشت NAT یا WSL برای این حالت به یک مسیر HTTPS قابل‌دسترسی از Supabase نیاز دارد. ارسال دوره‌ای فقط به دسترسی خروجی HTTPS نیاز دارد. برای دسترسی چند نفر به یک سرور از گزینهٔ ۱ منو استفاده کنید.
