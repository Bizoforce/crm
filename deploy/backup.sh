#!/bin/sh
# Once a day: the database and uploaded files into /backups, keeping KEEP_DAYS days.
# These files hold all company data. Copy them to another machine.
set -u
umask 077
while true; do
  stamp=$(date +%Y-%m-%dT%H-%M-%S)
  # Every database: the CRM's own and, with many companies, one for each.
  ok=yes
  databases=$(psql -h postgres -U crm -d postgres -Atc "select datname from pg_database where not datistemplate and datname <> 'postgres'") || ok=no
  [ -n "$databases" ] || ok=no
  for database in $databases; do
    name="crm-$stamp"
    [ "$database" = crm ] || name="crm-$stamp-$database"
    # Written under a temporary name so a half-finished file is never mistaken for a backup.
    if pg_dump -h postgres -U crm -Fc "$database" > "/backups/$name.dump.part"; then
      mv "/backups/$name.dump.part" "/backups/$name.dump"
    else
      ok=no
    fi
  done
  if tar -czf "/backups/crm-$stamp-uploads.tar.gz.part" -C /data/uploads .; then
    mv "/backups/crm-$stamp-uploads.tar.gz.part" "/backups/crm-$stamp-uploads.tar.gz"
  else
    ok=no
  fi
  if [ "$ok" = yes ]; then
    echo "backup $stamp done"
    # Old backups are only removed after a new one has succeeded completely.
    find /backups -maxdepth 1 -type f -name 'crm-*' -mtime "+${KEEP_DAYS:-14}" -delete
  else
    echo "BACKUP $stamp FAILED" >&2
  fi
  sleep 86400
done
