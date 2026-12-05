#!/bin/sh
set -eu

required="DB_INTERNAL_HOST DB_INTERNAL_PORT DB_NAME DB_USER DB_PASSWORD DB_HOSTNAME ORIGIN_CERT_B64 ORIGIN_KEY_B64 ORIGIN_ROOT_B64"
for name in $required; do
  eval "value=\${$name:-}"
  [ -n "$value" ] || { echo "Missing required runtime value: $name" >&2; exit 10; }
done

[ "$DB_NAME" = mkety ] && [ "$DB_USER" = trading_replica_vpc ] && [ "$DB_INTERNAL_PORT" = 5432 ] || exit 11
case "$DB_PASSWORD" in *[!0-9a-f]*) exit 11;; esac
[ "${#DB_PASSWORD}" -eq 64 ] || exit 11
case "$DB_INTERNAL_HOST" in *[!0-9.]*) exit 11;; esac
umask 077
mkdir -p /run/mkety
/stage-upstream-ca.sh /etc/mkety/coolify-ca.crt /run/mkety/coolify-ca.crt
printf '%s' "$ORIGIN_CERT_B64" | base64 -d > /run/mkety/server.crt
printf '%s' "$ORIGIN_KEY_B64" | base64 -d > /run/mkety/server.key
printf '%s' "$ORIGIN_ROOT_B64" | base64 -d > /run/mkety/origin-root.pem

escaped_password="$(printf '%s' "$DB_PASSWORD" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf '"%s" "%s"\n' "$DB_USER" "$escaped_password" > /run/mkety/userlist.txt

cat > /run/mkety/pgbouncer.ini <<EOF
[databases]
$DB_NAME = host=$DB_INTERNAL_HOST port=$DB_INTERNAL_PORT dbname=$DB_NAME user=$DB_USER

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6432
auth_type = scram-sha-256
auth_file = /run/mkety/userlist.txt
pool_mode = transaction
max_client_conn = 20
default_pool_size = 5
max_db_connections = 5
max_user_connections = 5
reserve_pool_size = 0
server_tls_sslmode = verify-ca
server_tls_ca_file = /run/mkety/coolify-ca.crt
client_tls_sslmode = require
client_tls_cert_file = /run/mkety/server.crt
client_tls_key_file = /run/mkety/server.key
EOF

chmod 600 /run/mkety/server.key /run/mkety/userlist.txt /run/mkety/pgbouncer.ini
chmod 644 /run/mkety/server.crt /run/mkety/origin-root.pem
chown -R mkety:mkety /run/mkety

openssl verify -CAfile /run/mkety/origin-root.pem /run/mkety/server.crt >/dev/null
openssl x509 -in /run/mkety/server.crt -noout -checkhost "$DB_HOSTNAME" >/dev/null
echo MKETY_PGBOUNCER_V2_CLIENT_CERT_OK=true

PGPASSWORD="$DB_PASSWORD" su-exec mkety psql "host=$DB_INTERNAL_HOST port=$DB_INTERNAL_PORT dbname=$DB_NAME user=$DB_USER sslmode=verify-ca sslrootcert=/run/mkety/coolify-ca.crt connect_timeout=10" -v ON_ERROR_STOP=1 -Atqc 'SELECT 1' | grep -qx 1
echo MKETY_PGBOUNCER_V2_UPSTREAM_VERIFY_OK=true

su-exec mkety /opt/pgbouncer/pgbouncer /run/mkety/pgbouncer.ini &
pid=$!

ready=no
for i in $(seq 1 30); do
  if openssl s_client -starttls postgres -connect 127.0.0.1:6432 -CAfile /run/mkety/origin-root.pem -verify_return_error -verify_hostname "$DB_HOSTNAME" </dev/null >/tmp/tls.txt 2>&1; then
    ready=yes
    break
  fi
  kill -0 "$pid" 2>/dev/null || { exit 31; }
  sleep 1
done
[ "$ready" = yes ] || { exit 32; }
grep -q 'Verify return code: 0 (ok)' /tmp/tls.txt
echo MKETY_PGBOUNCER_V2_CLIENT_TLS_OK=true

PGPASSWORD="$DB_PASSWORD" psql "host=$DB_HOSTNAME hostaddr=127.0.0.1 port=6432 dbname=$DB_NAME user=$DB_USER sslmode=verify-full sslrootcert=/run/mkety/origin-root.pem connect_timeout=10" -v ON_ERROR_STOP=1 -Atqc 'SELECT 1' | grep -qx 1
echo MKETY_PGBOUNCER_V2_QUERY_OK=true
ip="$(getent hosts "$(hostname)" | awk '{print $1}' | grep -E '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' | sort -u)"
[ "$(printf '%s\n' "$ip" | wc -l)" -eq 1 ] && [ -n "$ip" ] || exit 33
echo TRADING_PROXY_PRIVATE_IPV4="$ip"
echo MKETY_PGBOUNCER_V2_READY=true

wait "$pid"
