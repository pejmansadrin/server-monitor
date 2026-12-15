# Server Monitor

[راهنمای کاربر نهایی](USER_GUIDE.md)

اسکریپت Bash برای جمع‌آوری مصرف CPU، RAM و دیسک ریشهٔ لینوکس. تابع `server-monitor` گزارش‌های ارسالی و گزارش‌های لحظه‌ای را جداگانه در Supabase ذخیره می‌کند.

## آزمایش سریع

```bash
(tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSL 'https://raw.githubusercontent.com/pejmansadrin/server-monitor/32113334807cd467ec52fcf675cb94b879ebd2f6/server-report.sh' -o "$tmp" && bash "$tmp")
```

## ثبت و ارسال دوره‌ای

روی لینوکس Bash، curl و OpenSSL لازم است. فایل توکن را خصوصی نگه دارید.

```bash
umask 077
mkdir -p "$HOME/.config/server-monitor"
curl -fsSL 'https://raw.githubusercontent.com/pejmansadrin/server-monitor/32113334807cd467ec52fcf675cb94b879ebd2f6/server-report.sh' -o "$HOME/.config/server-monitor/server-report.sh"
(set -o noclobber; openssl rand -hex 32 > "$HOME/.config/server-monitor/push.token")
token=$(cat "$HOME/.config/server-monitor/push.token")
printf '%s' "$token" | sha256sum
unset token
```

هش ستون اول خروجی را در [SQL Editor](https://supabase.com/dashboard/project/vzjcengssfgbqreginyc/sql/new) جایگزین کنید و دستور را اجرا کنید. جدول قبلاً در پروژهٔ فعلی ساخته شده است.

```sql
insert into public.monitor_servers (label, push_token_hash)
values ('linux-01', 'PUSH_HASH') returning id;
```

ابتدا یک گزارش آزمایشی بفرستید. برای ارسال هر ۶۰ ثانیه `--push` را به `--watch` تغییر دهید. این حالت در پیش‌زمینه اجرا می‌شود. برای اجرای دائمی، با مدیر سرویس سرور دستور `--watch` را تحت حساب دارای دسترسی خواندن فایل توکن اجرا کنید.

```bash
MONITOR_PUSH_TOKEN_FILE="$HOME/.config/server-monitor/push.token" bash "$HOME/.config/server-monitor/server-report.sh" --push
```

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

یک توکن مستقل سوم برای فراخوانی Edge Function بسازید و هش آن را با همان روش توکن ارسال محاسبه کنید. در SQL Editor آدرس HTTPS قابل‌دسترسی سرور، توکن فایل `pull.token`، هش توکن اپراتور و شناسهٔ سطر را ثبت کنید. از توکن‌های واقعی در GitHub یا چت استفاده نکنید.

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

سرور پشت NAT یا WSL برای این حالت به یک مسیر HTTPS قابل‌دسترسی از Supabase نیاز دارد. ارسال دوره‌ای فقط به دسترسی خروجی HTTPS نیاز دارد. اتصال ربات، ثبت کاربر با کد و اعلان قطع ارتباط هنوز اضافه نشده‌اند.
